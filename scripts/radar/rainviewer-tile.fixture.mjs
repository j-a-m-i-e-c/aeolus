import { deflateSync } from 'node:zlib';

function chunk(name, bytes) {
  const b = Buffer.alloc(bytes.length + 12);
  b.writeUInt32BE(bytes.length, 0); b.write(name,4); bytes.copy(b,8); return b;
}
export function pngAt(point) {
  const n = 512;
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(n,0); ihdr.writeUInt32BE(n,4); ihdr[8]=8; ihdr[9]=6;
  const rows = Buffer.alloc((n*4+1)*n);
  if (point) {
    const {px,py} = point;
    for(let y=Math.max(0,py-14); y<Math.min(n,py+14); y++)
      for(let x=Math.max(0,px-14); x<Math.min(n,px+14); x++) {
        const offset = (n*4+1)*y+1+x*4;
        rows[offset]=11; rows[offset+1]=96; rows[offset+2]=255; rows[offset+3]=255;
      }
  }
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),
    chunk('IDAT',deflateSync(rows)),chunk('IEND',Buffer.alloc(0))]);
}
