// Duration of a PCM WAV file by walking its RIFF chunks.
const fs = require("fs");
function wavDuration(file) {
  const b = fs.readFileSync(file);
  let off = 12, byteRate = 0, dataBytes = 0;
  while (off + 8 <= b.length) {
    const id = b.toString("ascii", off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === "fmt ") byteRate = b.readUInt32LE(off + 16);
    if (id === "data") { dataBytes = size; break; }
    off += 8 + size + (size % 2);
  }
  return dataBytes / byteRate;
}
module.exports = { wavDuration };
if (require.main === module) {
  let total = 0;
  for (const s of require("./script.json")) {
    const d = wavDuration(`audio/${s.id}.wav`);
    total += d;
    console.log(s.id, d.toFixed(2) + "s");
  }
  console.log("narration total", total.toFixed(1) + "s");
}
