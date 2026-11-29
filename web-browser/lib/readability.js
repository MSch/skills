import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import sanitizeHtml from "sanitize-html";
import TurndownService from "turndown";

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });

export function extractReadableText({ html, baseURI, bodyText }) {
  const { document } = parseHTML(html);
  // A detached document has no page URL. Use Chrome's resolved base for links.
  Object.defineProperty(document, "baseURI", { value: baseURI });
  const article = new Readability(document).parse();
  if (article === null) return bodyText;

  // Readability can remove the original headline from the article body.
  const heading = document.createElement("h1");
  heading.textContent = article.title;
  return turndown.turndown(sanitizeHtml(heading.outerHTML + article.content));
}
