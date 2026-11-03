import { createHash } from 'node:crypto';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { Parser, DomUtils, parseDocument } from 'htmlparser2';
import { fromBuffer, type Entry, type ZipFile } from 'yauzl';
import { AppError } from '../errors/AppError.js';
export const BOOK_LIMITS = { upload: 16 * 1024 * 1024, total: 48 * 1024 * 1024, entry: 8 * 1024 * 1024, entries: 4000, paragraphs: 30000, characters: 12000000, page: 6000 };
export interface BookParagraph {
    id: string;
    text: string;
    ordinal: number;
    fingerprint: string;
}
export interface BookChapter {
    id: string;
    title: string;
    paragraphs: BookParagraph[];
}
export interface ParsedBook {
    title: string;
    author: string;
    sha256: string;
    chapters: BookChapter[];
    paragraphCount: number;
    cover?: {
        mime: string;
        data: Buffer;
    };
}
export const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const invalid = (message: string): never => { throw new AppError('validation_error', { message, userMessage: message }); };
export function archivePath(value: string) {
    if (!value || value.length > 800 || value.includes('\\') || /[\u0000-\u001f]/u.test(value) || value.startsWith('/') || value.split('/').some(p => p === '..') || /^[a-z]+:/iu.test(value))
        invalid('书籍包含不安全的资源路径');
    return value.replace(/^\.\//u, '');
}
function relative(from: string, href: string) {
    let decoded: string;
    try {
        decoded = decodeURIComponent(href.split('#')[0]!.split('?')[0]!);
    }
    catch {
        invalid('书籍资源路径编码非法');
    }
    if (decoded!.startsWith('/') || decoded!.includes('\\') || /^[a-z]+:/iu.test(decoded!))
        invalid('书籍不能加载远程资源');
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(from), decoded!));
    return archivePath(resolved);
}
function utf8(data: Buffer): string {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/^\ufeff/u, '');
    }
    catch {
        return invalid('书籍文本必须为有效 UTF-8 编码，请先转换编码后导入');
    }
}
/** TXT commonly uses GBK/GB18030 or BOM-labelled UTF-16; EPUB remains strict UTF-8. */
function txt(data: Buffer): string {
    let value: string | undefined;
    const bom = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? 'utf-8' : data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : undefined;
    if (bom) {
        try { value = new TextDecoder(bom, { fatal: true }).decode(data); } catch { /* Reject broken BOM encoding rather than guess another. */ }
    } else {
        for (const encoding of ['utf-8', 'gb18030']) {
            try { value = new TextDecoder(encoding, { fatal: true }).decode(data); break; } catch { /* Try only the supported strict fallback. */ }
        }
    }
    if (value === undefined) invalid('书籍文本编码无法识别，请使用 UTF-8、GBK/GB18030 或带 BOM 的 UTF-16');
    if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(value!)) invalid('TXT 包含二进制内容');
    return value!.replace(/^\ufeff/u, '');
}
function paragraphs(text: string) {
    const lines = text.replace(/\r\n?/gu, '\n').split('\n'), nonEmpty = lines.filter(l => l.trim()).length;
    // Same paragraph-boundary design as Coread: preserve indented Chinese paragraphs and chapter headings.
    const indented = lines.filter(l => /^(?:　| {2})/u.test(l)).length;
    return (indented > nonEmpty * .2 ? text.replace(/\r\n?/gu, '\n').split(/\n(?=(?:　| {2}|第[\d一二三四五六七八九十百千]+[章节回]))|\n\s*\n/gu) : text.split(/\n\s*\n/gu)).flatMap(block => {
        const t = block.trim();
        if (!t)
            return [];
        const chars = Array.from(t), out: string[] = [];
        for (let i = 0; i < chars.length; i += BOOK_LIMITS.page)
            out.push(chars.slice(i, i + BOOK_LIMITS.page).join(''));
        return out;
    });
}
function xml(text: string, tag: (name: string, attrs: Record<string, string>) => void) {
    if (/<!\s*(?:DOCTYPE|ENTITY)/iu.test(text))
        invalid('书籍 XML 不允许 DTD 或实体声明');
    const parser = new Parser({ onopentag: (name, attrs) => tag(name.split(':').at(-1)!, attrs) }, { xmlMode: true, decodeEntities: true });
    parser.write(text);
    parser.end();
}
function plain(html: string) {
    // HTML is parsed only to text. Scripts/styles and remote assets are never rendered or executed.
    const document = parseDocument(html, { decodeEntities: true });
    const clean = (nodes: typeof document.children): string => nodes.map(n => {
        if (n.type === 'text')
            return n.data;
        if ('name' in n && ['script', 'style', 'iframe', 'object', 'svg', 'head'].includes(n.name.toLowerCase()))
            return '';
        if ('children' in n) {
            const t = clean(n.children);
            return 'name' in n && /^(p|div|section|h[1-6]|li|br|blockquote|tr)$/u.test(n.name) ? '\n\n' + t + '\n\n' : t;
        }
        return '';
    }).join('');
    return clean(document.children).replace(/[ \t]+/gu, ' ').replace(/\n\s*\n\s*\n/gu, '\n\n').trim();
}
async function unzip(buffer: Buffer) {
    return new Promise<Map<string, Buffer>>((resolve, reject) => {
        fromBuffer(buffer, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true }, (error, zip) => {
            if (error || !zip) {
                reject(new AppError('validation_error', { message: 'EPUB 压缩包损坏' }));
                return;
            }
            const files = new Map<string, Buffer>(), names = new Set<string>();
            let count = 0, total = 0, done = false;
            const fail = () => {
                if (done)
                    return;
                done = true;
                zip.close();
                reject(new AppError('validation_error', { message: 'EPUB 条目损坏、包含链接/重复路径，或超过安全大小限制' }));
            };
            zip.on('error', fail);
            zip.on('end', () => {
                if (!done) {
                    done = true;
                    zip.close();
                    resolve(files);
                }
            });
            zip.on('entry', (entry: Entry) => void (async () => {
                if (++count > BOOK_LIMITS.entries)
                    throw Error('entries');
                const dir = entry.fileName.endsWith('/');
                const name = archivePath(dir ? entry.fileName.slice(0, -1) : entry.fileName), type = (entry.externalFileAttributes >>> 16) & 0xf000;
                if ((type !== 0 && type !== (dir ? 0x4000 : 0x8000)) || (entry.generalPurposeBitFlag & 1) || names.has(name.normalize('NFKC').toLowerCase()))
                    throw Error('unsafe');
                names.add(name.normalize('NFKC').toLowerCase());
                if (dir) {
                    if (entry.uncompressedSize)
                        throw Error('directory');
                    return;
                }
                total += entry.uncompressedSize;
                if (entry.uncompressedSize > BOOK_LIMITS.entry || total > BOOK_LIMITS.total || entry.uncompressedSize / Math.max(1, entry.compressedSize) > 200)
                    throw Error('size');
                const data = await readEntry(zip, entry);
                files.set(name, data);
            })().then(() => {
                if (!done)
                    zip.readEntry();
            }, fail));
            zip.readEntry();
        });
    });
}
function readEntry(zip: ZipFile, entry: Entry) {
    return new Promise<Buffer>((resolve, reject) => zip.openReadStream(entry, (error, stream) => {
        if (error || !stream) {
            reject(Error('entry'));
            return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > BOOK_LIMITS.entry) {
                stream.destroy(Error('size'));
                return;
            }
            chunks.push(chunk);
        });
        stream.on('error', reject);
        stream.on('end', () => {
            if (size !== entry.uncompressedSize || crc32(Buffer.concat(chunks)) !== entry.crc32)
                reject(Error('size'));
            else
                resolve(Buffer.concat(chunks));
        });
    }));
}
export async function parseBook(data: Buffer, filename: string): Promise<ParsedBook> {
    if (!data.length || data.length > BOOK_LIMITS.upload)
        invalid('书籍不能为空，最大 16 MiB');
    const hash = digest(data), sources: {
        path: string;
        title: string;
        text: string;
    }[] = [];
    let title = filename.replace(/\.(epub|txt)$/iu, ''), author = '', cover: ParsedBook['cover'];
    if (/\.txt$/iu.test(filename)) {
        const text = txt(data);
        if (text.includes('\0'))
            invalid('TXT 包含二进制内容');
        const chunks = text.split(/(?=^第[\d一二三四五六七八九十百千万]+[章节回][^\n]*$)/gmu).filter(s => s.trim());
        for (const [i, t] of chunks.entries())
            sources.push({ path: 'text/' + i, title: /^第.+[章节回]/u.test(t) ? t.split('\n')[0]!.slice(0, 200) : i ? '章节 ' + (i + 1) : title, text: t });
    }
    else if (/\.epub$/iu.test(filename)) {
        const files = await unzip(data);
        if (files.get('mimetype')?.toString().trim() !== 'application/epub+zip')
            invalid('不是有效的 EPUB 文件');
        const container = files.get('META-INF/container.xml');
        if (!container)
            invalid('EPUB 缺少 container.xml');
        let opf = '';
        xml(utf8(container!), (name, attrs) => {
            if (name === 'rootfile' && !opf)
                opf = archivePath(attrs['full-path'] ?? '');
        });
        const packageData = files.get(opf);
        if (!packageData)
            invalid('EPUB 缺少图书目录');
        const manifest = new Map<string, {
            href: string;
            type: string;
            properties: string;
        }>(), spine: string[] = [];
        let coverId = '';
        xml(utf8(packageData!), (name, a) => {
            if (name === 'item' && a.id && a.href)
                manifest.set(a.id, { href: relative(opf, a.href), type: a['media-type'] ?? '', properties: a.properties ?? '' });
            if (name === 'itemref' && a.idref)
                spine.push(a.idref);
            if (name === 'meta' && a.name === 'cover')
                coverId = a.content ?? '';
        });
        const doc = parseDocument(utf8(packageData!), { xmlMode: true, decodeEntities: true });
        const found = DomUtils.findAll(n => n.name === 'dc:title' || n.name === 'title', doc.children)[0];
        if (found)
            title = DomUtils.textContent(found).trim() || title;
        const creator = DomUtils.findAll(n => n.name === 'dc:creator' || n.name === 'creator', doc.children)[0];
        if (creator)
            author = DomUtils.textContent(creator).trim();
        if (!spine.length)
            invalid('EPUB 缺少阅读顺序');
        for (const id of spine) {
            const item = manifest.get(id);
            if (!item || !item.type.includes('html') || item.properties.split(' ').includes('nav'))
                continue;
            const raw = files.get(item.href);
            if (!raw)
                invalid('EPUB 章节资源缺失');
            const text = plain(utf8(raw!));
            if (text)
                sources.push({ path: item.href, title: text.split('\n').find(t => t.trim())?.slice(0, 200) ?? '章节', text });
        }
        const image = manifest.get(coverId) || [...manifest.values()].find(v => v.properties.split(' ').includes('cover-image'));
        if (image && ['image/png', 'image/jpeg', 'image/webp'].includes(image.type)) {
            const bytes = files.get(image.href);
            if (bytes && bytes.length <= 2 * 1024 * 1024 && ((image.type === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) || (image.type === 'image/jpeg' && bytes[0] === 255 && bytes[1] === 216) || (image.type === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')))
                cover = { mime: image.type, data: bytes };
        }
    }
    else
        invalid('目前只支持 EPUB 和 UTF-8 TXT');
    let ordinal = 0, characters = 0;
    const chapters = sources.map(source => ({ id: digest(hash + '\0' + source.path).slice(0, 32), title: source.title, paragraphs: paragraphs(source.text).map((text, index) => { characters += Array.from(text).length; const fingerprint = digest(text); return { id: digest(hash + '\0' + source.path + '\0' + index + '\0' + fingerprint).slice(0, 40), text, ordinal: ordinal++, fingerprint }; }) })).filter(c => c.paragraphs.length);
    if (!ordinal || ordinal > BOOK_LIMITS.paragraphs || characters > BOOK_LIMITS.characters)
        invalid('书籍没有可读正文，或章节/文字超过安全限制');
    return { title: title.slice(0, 300), author: author.slice(0, 200), sha256: hash, chapters, paragraphCount: ordinal, ...(cover ? { cover } : {}) };
}
