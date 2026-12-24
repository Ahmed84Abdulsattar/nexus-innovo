import type { Buffer } from 'node:buffer';
import { SaxesParser, type SaxesAttributeNS, type SaxesTagNS } from 'saxes';

/**
 * One way to read an XML part of a workbook: a streaming parser (saxes) fed in small pieces, so a large part
 * is never held as one string and a handler can stop the read at any point.
 *
 * Before the parser sees a byte, the part is refused if it has a DOCTYPE or an entity declaration (entity
 * expansion), or if it is UTF-16 (the two checks above would not see it). saxes expands only the five XML
 * entities and character references, and stops on anything else.
 */

export type XmlAttributes = Record<string, SaxesAttributeNS>;

export interface XmlHandlers {
  /**
   * `name` is the local name: a prefix (`x:row`) is dropped, so a part with prefixed names reads the same.
   * `depth` is 1 for the root element. Readers match an element by its name AND its depth, so the same name
   * deeper down (inside an extension list, say) is never taken for the real thing.
   */
  open?: (name: string, attributes: XmlAttributes, depth: number) => void;
  close?: (name: string, depth: number) => void;
  /** Called only while `wantsText()` is true, so text nobody reads is never collected. */
  text?: (text: string) => void;
  wantsText?: () => boolean;
}

/** Thrown by a handler to stop a read with an outcome. It is caught by the caller of `readXml`. */
export class StopRead<T> extends Error {
  constructor(readonly outcome: T) {
    super('stop');
  }
}

const CHUNK_BYTES = 64 * 1024;

function isUtf16(xml: Buffer): boolean {
  if (xml.length < 2) return false;
  if ((xml[0] === 0xff && xml[1] === 0xfe) || (xml[0] === 0xfe && xml[1] === 0xff)) return true;
  return xml.subarray(0, 4).includes(0);
}

/** True for XML this package will not parse at all. */
export function isUnsafeXml(xml: Buffer): boolean {
  return isUtf16(xml) || xml.includes('<!DOCTYPE') || xml.includes('<!ENTITY');
}

/**
 * Reads one XML part. Returns false when the part is unsafe or not well-formed. A `StopRead` thrown by a
 * handler passes through to the caller.
 */
export function readXml(xml: Buffer, handlers: XmlHandlers): boolean {
  if (isUnsafeXml(xml)) return false;

  const parser = new SaxesParser({ xmlns: true, position: false });
  let failed = false;
  parser.on('error', () => {
    failed = true;
  });
  let depth = 0;
  const open = handlers.open;
  const close = handlers.close;
  parser.on('opentag', (tag: SaxesTagNS) => {
    depth += 1;
    open?.(tag.local, tag.attributes, depth);
  });
  parser.on('closetag', (tag: SaxesTagNS) => {
    close?.(tag.local, depth);
    depth -= 1;
  });
  if (handlers.text) {
    const text = handlers.text;
    const wanted = handlers.wantsText ?? (() => true);
    const onText = (value: string): void => {
      if (wanted()) text(value);
    };
    parser.on('text', onText);
    parser.on('cdata', onText);
  }

  // `fatal` refuses bytes that are not UTF-8. `stream` keeps a character that is split over two pieces whole.
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for (let at = 0; at < xml.length && !failed; at += CHUNK_BYTES) {
      parser.write(decoder.decode(xml.subarray(at, at + CHUNK_BYTES), { stream: true }));
    }
    if (!failed) parser.write(decoder.decode()).close();
  } catch (error) {
    if (error instanceof StopRead) throw error;
    return false;
  }
  return !failed;
}

/** The value of a plain attribute (one with no prefix), or undefined. */
export const attr = (attributes: XmlAttributes, name: string): string | undefined =>
  attributes[name]?.value;

/** The `r:id` of an element: the attribute `id` in the relationships namespace, whatever its prefix. */
export function relationshipId(attributes: XmlAttributes): string | undefined {
  for (const attribute of Object.values(attributes)) {
    if (attribute.local === 'id' && attribute.uri.endsWith('/relationships'))
      return attribute.value;
  }
  return undefined;
}

/** An OOXML boolean attribute: `1` and `true` are true. */
export const isTrue = (value: string | undefined): boolean => value === '1' || value === 'true';

/**
 * Excel writes a character that XML cannot hold as `_xHHHH_` (`_x000D_` for a carriage return) and an
 * underscore that would look like one as `_x005F_`. This gives the text back as the sheet shows it.
 */
export function decodeEscapes(text: string): string {
  if (!text.includes('_x')) return text;
  return text.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}
