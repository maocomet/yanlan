import http from "node:http";
import { validatePdfCss } from "./css.js";
import { Parser } from "htmlparser2";
import { AppError } from "../errors/AppError.js";
export const ARTIFACT_OUTPUT_LIMIT = 10 * 1024 * 1024;
export interface PdfRenderer {
  available(): Promise<boolean>;
  render(html: string, pageSize: string, signal?: AbortSignal): Promise<Buffer>;
}
const fail = (reason = "pdf_invalid_source"): never => {
  throw new AppError("validation_error", {
    message: "PDF 源码含不允许的元素、资源或过高复杂度",
    userMessage: "PDF 源码含不允许的元素、资源或过高复杂度",
    technicalDetails: { stage: "source_validation", reason },
  });
};
const tags = new Set(
  "html head meta title body style main article section aside address figure figcaption header footer div span p h1 h2 h3 h4 h5 h6 ul ol li dl dt dd strong b em i small sub sup mark s u blockquote pre code br hr table thead tbody tfoot tr th td colgroup col svg g defs path rect circle ellipse line polyline polygon text tspan lineargradient radialgradient stop clippath".split(
    " ",
  ),
);
/** Defense in depth; OS isolation remains mandatory even after this validation. */
export function validatePdfSource(html: string): void {
  if (
    Buffer.byteLength(html) > 524288 ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(html) ||
    /<!\s*(?:entity|doctype)[^>]*\b(?:system|public)\b/i.test(html)
  )
    fail();
  let nodes = 0,
    depth = 0,
    styleDepth = 0,
    styleText = "";
  const checkCss = (value: string, context: "stylesheet" | "declarationList" | "value") => {
    try { validatePdfCss(value, context); } catch { fail("pdf_invalid_css"); }
  };
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (!tags.has(name) || ++nodes > 4000 || ++depth > 40) fail();
        if (name === "style") { styleDepth++; styleText = ""; }
        if (
          name === "meta" &&
          (Object.keys(attrs).length !== 1 ||
            typeof attrs.charset !== "string" ||
            attrs.charset.toLowerCase().replace("-", "") !== "utf8")
        )
          fail();
        for (const [k, v] of Object.entries(attrs)) {
          if (
            k.startsWith("on") ||
            /^(href|xlink:href|src|srcset|action|formaction|poster|xml:base)$/i.test(
              k,
            ) ||
            v.length > 16000 ||
            /[\u0000-\u0008]/.test(v)
          )
            fail();
          if (k === "type" && name === "style" && v.toLowerCase() === "text/css") continue;
          if (
            !/^(charset|id|class|style|lang|dir|colspan|rowspan|width|height|viewbox|xmlns|d|x|y|x1|x2|y1|y2|cx|cy|r|rx|ry|points|fill|fill-opacity|stroke|stroke-width|stroke-opacity|transform|opacity|offset|stop-color|stop-opacity|font-size|font-family|font-weight|text-anchor|dominant-baseline|preserveaspectratio|clip-path|gradientunits|gradienttransform)$/.test(
              k,
            )
          )
            fail();
          if (k === "style") { checkCss(v, "declarationList"); continue; }
          if (["fill","stroke","clip-path","font-family"].includes(k)) { checkCss(v, "value"); continue; }
          if (
            /(?:url\s*\(|(?:https?|file|data|javascript):|\\)/i.test(v) &&
            !(k === "xmlns" && v === "http://www.w3.org/2000/svg")
          )
            fail();
        }
      },
      onclosetag(name) {
        if (name === "style" && styleDepth) { checkCss(styleText, "stylesheet"); styleDepth--; }
        depth--;
      },
      ontext(text) {
        if (styleDepth) styleText += text;
      },
      onprocessinginstruction(name) {
        if (name !== "!doctype") fail();
      },
    },
    { decodeEntities: true, lowerCaseAttributeNames: true },
  );
  parser.write(html);
  parser.end();

}
export class UnixPdfRenderer implements PdfRenderer {
  constructor(private socketPath?: string) {}
  private request(
    path: string,
    body?: string,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      if (!this.socketPath?.startsWith("/") || signal?.aborted)
        return reject(new Error("pdf_renderer_unavailable"));
      const req = http.request(
        {
          socketPath: this.socketPath,
          path,
          method: body ? "POST" : "GET",
          headers: { "content-type": "application/json" },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (b: Buffer) => {
            size += b.length;
            if (size > ARTIFACT_OUTPUT_LIMIT) {
              req.destroy();
              reject(new Error("pdf_output_limit"));
            } else chunks.push(b);
          });
          res.on("end", () => {
            const body=Buffer.concat(chunks);
            if(res.statusCode===200){resolve(body);return;}
            let reason='pdf_render_failed';
            try { const code=JSON.parse(body.toString()).error;if(['pdf_invalid_css','pdf_invalid_source','pdf_render_limit','pdf_sandbox_required','render_timeout','renderer_busy'].includes(code))reason=code; } catch { /* Never propagate response text or source. */ }
            const message=res.statusCode===504?'PDF 渲染超时，文件未发布':res.statusCode===429?'PDF 渲染繁忙，请稍后核对草稿':reason==='pdf_invalid_css'?'PDF 样式含不允许的语法或资源':reason==='pdf_render_limit'?'PDF 超过页数、大小或运行资源限制':'PDF 渲染失败：源码或资源限制不兼容';
            reject(new AppError('invalid_state',{message,userMessage:message,technicalDetails:{stage:'pdf_render',reason}}));
          });
          res.on("error", reject);
        },
      );
      const abort = () => req.destroy(new Error("pdf_render_cancelled"));
      signal?.addEventListener("abort", abort, { once: true });
      req.once("close", () => signal?.removeEventListener("abort", abort));
      req.once("error", reject);
      req.setTimeout(body ? 24000 : 750, () =>
        req.destroy(new Error("pdf_renderer_timeout")),
      );
      req.end(body);
    });
  }
  async available() {
    try {
      const v = JSON.parse((await this.request("/healthz")).toString());
      return (
        v.protocol === "yanlan-pdf-v1" &&
        v.isolated === true &&
        v.cjk_font === true
      );
    } catch {
      return false;
    }
  }
  async render(html: string, pageSize: string, signal?: AbortSignal) {
    validatePdfSource(html);
    if (!(await this.available()))
      throw new AppError("invalid_state", {
        message: "PDF 安全渲染服务不可用；可创建 Markdown 或 TXT",
        userMessage: "PDF 安全渲染服务不可用；可创建 Markdown 或 TXT",
        technicalDetails: {stage:"pdf_render",reason:"pdf_renderer_unavailable"},
      });
    const b = await this.request(
      "/v1/render",
      JSON.stringify({ html, page_size: pageSize }),
      signal,
    );
    if (!b.subarray(0, 5).equals(Buffer.from("%PDF-")))
      throw new Error("pdf_invalid_output");
    return b;
  }
}
