import {crc32,deflateRawSync} from 'node:zlib';
export const skillDocument=(name='fictional-novel',body='仅使用虚构人物。请先列出故事大纲，再写正文。')=>`---\nname: ${name}\ndescription: 帮助创作虚构小说和故事大纲\n---\n${body}\n`;
/** Pure in-memory fixture archive; no shell, private files or external archive program. */
export function skillZip(files:{path:string;text:string;mode?:number;deflate?:boolean;size?:number;crc?:number}[]):Buffer{
 const local:Buffer[]=[],central:Buffer[]=[];let offset=0;
 for(const f of files){
  const path=Buffer.from(f.path),raw=Buffer.from(f.text),data=f.deflate?deflateRawSync(raw):raw,crc=f.crc??crc32(raw),size=f.size??raw.length;
  const l=Buffer.alloc(30);l.writeUInt32LE(0x04034b50);l.writeUInt16LE(20,4);l.writeUInt16LE(0x800,6);l.writeUInt16LE(f.deflate?8:0,8);l.writeUInt32LE(crc,14);l.writeUInt32LE(data.length,18);l.writeUInt32LE(size,22);l.writeUInt16LE(path.length,26);
  local.push(l,path,data);
  const c=Buffer.alloc(46);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(3*256+20,4);c.writeUInt16LE(20,6);c.writeUInt16LE(0x800,8);c.writeUInt16LE(f.deflate?8:0,10);c.writeUInt32LE(crc,16);c.writeUInt32LE(data.length,20);c.writeUInt32LE(size,24);c.writeUInt16LE(path.length,28);c.writeUInt32LE(((f.mode??0x81a4)<<16)>>>0,38);c.writeUInt32LE(offset,42);central.push(c,path);offset+=l.length+path.length+data.length;
 }
 const index=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(files.length,8);end.writeUInt16LE(files.length,10);end.writeUInt32LE(index.length,12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...local,index,end]);
}
