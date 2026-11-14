import { parse, walk, ident } from 'css-tree';
/** Parse before inspecting: identifiers and functions may contain CSS escapes.
 * OS isolation and the renderer's deny-all fetcher remain mandatory. */
export const PDF_CSS_RULES = new Set(['page','media','top-left','top-center','top-right','bottom-left','bottom-center','bottom-right']);
const functions = new Set('rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix calc min max clamp repeat minmax fit-content var env counter counters linear-gradient radial-gradient repeating-linear-gradient repeating-radial-gradient rotate rotatex rotatey rotatez rotate3d scale scalex scaley scalez scale3d translate translatex translatey translatez translate3d skew skewx skewy matrix matrix3d cubic-bezier steps'.split(' '));
export function validatePdfCss(source: string, context: 'stylesheet' | 'declarationList' | 'value' = 'stylesheet'): void {
  const reject = (): never => { throw new Error('unsafe_pdf_css'); };
  const decode = (s:string) => ident.decode(s).toLowerCase();
  try {
    const ast = parse(source, { context, positions: true, parseCustomProperty: true, onParseError: reject });
    let nodes=0;
    walk(ast, n => {
      if (++nodes>20000 || n.type==='Raw' || n.type==='Url') reject();
      if(n.type==='Atrule'&&!PDF_CSS_RULES.has(decode(n.name))) reject();
      if(n.type==='Function'&&!functions.has(decode(n.name))) reject();
      if(n.type==='Declaration'&&['behavior','-moz-binding'].includes(decode(n.property))) reject();
      if(n.type==='String'&&n.loc){const raw=source.slice(n.loc.start.offset,n.loc.end.offset);if(raw.length<2||raw[raw.length-1]!==raw[0])reject();}
      if(n.type==='String'&&/(?:https?|file|data|javascript):/i.test(n.value)) reject();
      if(n.type==='Dimension'&&Math.abs(Number(n.value))>=10000)reject();
      if((n.type==='Number'||n.type==='Dimension'||n.type==='Percentage')&&(!Number.isFinite(Number(n.value))||Math.abs(Number(n.value))>100000)) reject();
    });
  } catch { reject(); }
}
