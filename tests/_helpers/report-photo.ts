import sharp from "sharp";
import { createHash } from "node:crypto";

// Deliberately synthetic calibration card. Not a commercial observation.
export async function reportPhoto(label:string, opts?:{annotated?:boolean;png?:boolean;comparison?:boolean}) {
  const tag=label.replace(/[^a-zA-Z0-9_ -]/g,"").slice(0,28);
  const items=opts?.comparison ? ["A","B","C"] : ["A"];
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="750" height="430" viewBox="0 0 750 430">
    <rect width="750" height="430" fill="#ecf2f7"/>
    <g font-family="sans-serif" font-size="20" fill="#1c3c54">
    <text x="30" y="36">TEST FIXTURE / ${tag}</text>
    ${items.map((v,i)=>`<g transform="translate(${opts?.comparison?i*228+37:263} 56)">
      <path d="M0 73L50 22L76 12Q109 41 142 12L167 22L218 73L184 112L168 99V248H50V99L34 112Z"
        fill="${["#206478","#5d849a","#335775"][i]}" stroke="#18394c" stroke-width="3"/>
      <path d="M50 120H168M50 238H168" stroke="#cfe1e7" stroke-dasharray="5 4" stroke-width="3"/>
      <text x="98" y="200" font-size="36" fill="white">${v}</text>
      <path d="M76 118l24 8" stroke="#fff" stroke-width="4"/>
      ${opts?.annotated?'<circle cx="88" cy="122" r="25" fill="none" stroke="#ff4a37" stroke-width="6"/><text x="122" y="106" fill="#fff">D01</text>':""}
      </g>`).join("")}
    <rect x="24" y="332" width="702" height="70" fill="#fff" stroke="#324955"/>
    ${Array.from({length:71},(_,i)=>`<path d="M${25+10*i} 332v${i%10===0?30:14}" stroke="#283e54" stroke-width="2"/>${i%10===0?`<text x="${26+10*i}" y="390">${i/10}</text>`:""}`).join("")}</g></svg>`;
  const image=sharp(Buffer.from(svg));
  const bytes=await (opts?.png?image.png():image.jpeg({quality:96})).toBuffer();
  return {bytes,digest:createHash("sha256").update(bytes).digest("hex")};
}
