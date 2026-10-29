import { it, expect } from 'vitest';
import { parseBook, archivePath, BOOK_LIMITS } from '../src/reading/book.js';
import { skillZip } from './helpers/skill-zip.js';
function epub(extra: {
    path: string;
    text: string;
    mode?: number;
    crc?: number;
}[] = []) {
    return skillZip([
        { path: 'mimetype', text: 'application/epub+zip' },
        { path: 'META-INF/container.xml', text: '<container><rootfiles><rootfile full-path="OEBPS/book.opf"/></rootfiles></container>' },
        { path: 'OEBPS/book.opf', text: '<package><metadata><dc:title>虚构灯塔</dc:title><dc:creator>虚构作者</dc:creator></metadata><manifest><item id="a" href="first.xhtml" media-type="application/xhtml+xml"/><item id="b" href="second.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="b"/><itemref idref="a"/></spine></package>' },
        { path: 'OEBPS/first.xhtml', text: '<html><body><p>第一段</p><script>不要执行或显示</script><p>第二段</p></body></html>' },
        { path: 'OEBPS/second.xhtml', text: '<h1>另一章</h1><p>从这里开始</p>' }, ...extra
    ]);
}
it('EPUB follows spine order, extracts safe text and stable content-version anchors', async () => {
    const bytes = epub(), a = await parseBook(bytes, 'book.epub'), b = await parseBook(bytes, 'renamed.epub');
    expect(a.title).toBe('虚构灯塔');
    expect(a.author).toBe('虚构作者');
    expect(a.chapters[0].paragraphs[0].text).toBe('另一章');
    expect(a.chapters).toEqual(b.chapters);
    expect(JSON.stringify(a)).not.toContain('不要执行或显示');
    const c = await parseBook(Buffer.from('第一章\n\n窗边的一盏灯\n\n第二章\n\n远处的海'), 'book.txt');
    expect(c.paragraphCount).toBe(4);
    expect(new Set(c.chapters.flatMap(x => x.paragraphs.map(p => p.id))).size).toBe(4);
    expect((await parseBook(Buffer.from('改变后的正文'), 'book.txt')).sha256).not.toBe(c.sha256);
});
it('rejects path escapes, links, duplicate names, CRC damage, invalid UTF8 and hostile XML', async () => {
    for (const name of ['/etc/passwd', '../escape', 'a/../../x', 'file:///x', 'a\\b'])
        expect(() => archivePath(name)).toThrow();
    for (const extra of [[{ path: '../escape', text: 'x' }], [{ path: 'link', text: 'secret', mode: 0xa1ff }], [{ path: 'MIMETYPE', text: 'duplicate' }], [{ path: 'bad', text: 'corrupt', crc: 0 }], [{ path: 'OEBPS/evil', text: 'x' }, { path: 'OEBPS/evil', text: 'y' }]])
        await expect(parseBook(epub(extra), 'bad.epub')).rejects.toThrow();
    await expect(parseBook(Buffer.from([0xff, 0xfe, 0, 1]), 'bad.txt')).rejects.toThrow();
    await expect(parseBook(Buffer.alloc(BOOK_LIMITS.upload + 1), 'large.txt')).rejects.toThrow();
    const bad = skillZip([{ path: 'mimetype', text: 'application/epub+zip' }, { path: 'META-INF/container.xml', text: '<!DOCTYPE x [<!ENTITY s SYSTEM "file:///secret">]><rootfile full-path="x"/>' }]);
    await expect(parseBook(bad, 'bad.epub')).rejects.toThrow();
});
