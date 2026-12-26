import {
  isMonochromeSourceControlIcon,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { faviconUrlForOrigin } from "@t3tools/shared/favicon";
import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

import { resolveExternalWebLinkHost } from "./chat/externalLinkContextMenu";

// The bare links a sent message turns clickable. A backtick before one means it is code.
const LINK_PATTERN = /(?<![^\s*_~([<])(?:https?:\/\/|www\.)[^\s<`\uFFFC]+/giu;

function trimLink(link: string): string {
  let trimmed = link.replace(/[?!.,:;*_~'"\]]+$/u, "");
  // A closing parenthesis belongs to the link only when the link opened it.
  while (trimmed.endsWith(")") && trimmed.split("(").length < trimmed.split(")").length) {
    trimmed = trimmed.slice(0, -1).replace(/[?!.,:;*_~'"\]]+$/u, "");
  }
  return trimmed;
}

const svgUrl = (viewBox: string, body: string) =>
  `url("data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${body}</svg>`,
  )}")`;

const GLOBE_ICON = svgUrl(
  "0 0 24 24",
  '<g fill="none" stroke="black" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20"/></g>',
);

/** A source-control mark drawn in the text colour, so it can be tinted like the link. */
function brandMask(host: string): string | null {
  const icon = sourceControlClients.findByPublicDomain(host)?.icon;
  if (!icon || !isMonochromeSourceControlIcon(icon)) return null;
  return svgUrl(
    icon.viewBox,
    icon.paths
      .map((path) => `<path d="${path.d}" fill-rule="${path.fillRule ?? "nonzero"}"/>`)
      .join(""),
  );
}

/** Favicon URLs by whether they loaded; absent until first requested. */
const favicons = new Map<string, "loading" | "loaded" | "failed">();

interface LinkState {
  readonly decorations: DecorationSet;
  /** Favicons on screen that have not been requested yet. */
  readonly wanted: ReadonlyArray<string>;
}

const composerLinkKey = new PluginKey<LinkState>("composerLink");

function decorateLinks(doc: ProseMirrorNode): LinkState {
  const decorations: Decoration[] = [];
  const wanted: string[] = [];
  const codeMark = doc.type.schema.marks.code;
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (node.type.spec.code) return false;
    const text = node.textBetween(0, node.content.size, undefined, (leaf) =>
      leaf.type.name === "hardBreak" ? "\n" : "\uFFFC",
    );
    for (const match of text.matchAll(LINK_PATTERN)) {
      const link = trimLink(match[0]);
      const scheme = /^(?:https?:\/\/|www\.)/iu.exec(link)?.[0];
      if (!scheme) continue;
      const host = resolveExternalWebLinkHost(
        scheme.toLowerCase() === "www." ? `http://${link}` : link,
      );
      const from = pos + 1 + match.index;
      const to = from + link.length;
      if (!host || (codeMark && doc.rangeHasMark(from, to, codeMark))) continue;

      let mask = brandMask(host);
      const favicon = mask ? null : faviconUrlForOrigin(`https://${host}`);
      const loaded = favicon !== null && favicons.get(favicon) === "loaded";
      if (favicon !== null && !favicons.has(favicon)) wanted.push(favicon);
      if (!mask && !loaded) mask = GLOBE_ICON;

      decorations.push(
        Decoration.inline(from, to, { class: "composer-link", spellcheck: "false" }),
        // The icon hangs off the scheme, which never wraps, so the two stay on one line.
        Decoration.inline(from, from + scheme.length, {
          class: "composer-link-start",
          style: mask
            ? `--composer-link-mask:${mask}`
            : `--composer-link-favicon:url("${favicon}")`,
          ...(mask ? {} : { "data-composer-link-favicon": "" }),
        }),
      );
    }
    return false;
  });
  return { decorations: DecorationSet.create(doc, decorations), wanted };
}

/** Draws links in the draft as messages do, while they stay ordinary editable text. */
export const ComposerLinkExtension = Extension.create({
  name: "composerLink",
  addProseMirrorPlugins() {
    return [
      new Plugin<LinkState>({
        key: composerLinkKey,
        state: {
          init: (_config, state) => decorateLinks(state.doc),
          apply: (transaction, value, _oldState, newState) =>
            transaction.docChanged || transaction.getMeta(composerLinkKey)
              ? decorateLinks(newState.doc)
              : value,
        },
        props: {
          decorations: (state) => composerLinkKey.getState(state)?.decorations,
        },
        view(view) {
          let destroyed = false;
          const load = () => {
            for (const url of composerLinkKey.getState(view.state)?.wanted ?? []) {
              if (favicons.has(url)) continue;
              favicons.set(url, "loading");
              const image = new Image();
              const settle = (result: "loaded" | "failed") => () => {
                favicons.set(url, result);
                if (!destroyed) view.dispatch(view.state.tr.setMeta(composerLinkKey, true));
              };
              image.onload = settle("loaded");
              image.onerror = settle("failed");
              image.src = url;
            }
          };
          load();
          return {
            update: load,
            destroy() {
              destroyed = true;
            },
          };
        },
      }),
    ];
  },
});
