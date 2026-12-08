import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { BoundingBox, Language } from '../types.js';
import { redactUrl } from '../utils/redact.js';

export interface OverflowCulprit {
  selector: string;
  overflowPx: number;
  boundingBox: BoundingBox;
  inFirstFold: boolean;
}

export interface OccludedCtaItem {
  selector: string;
  label: string;
  occluderSelector: string;
  occludedPoints: number;
  totalPoints: number;
  occlusionRatio: string;
  inFirstFold: boolean;
  boundingBox: BoundingBox;
}

export interface BrokenImageItem {
  selector: string;
  redactedSrc: string;
  inFirstFold: boolean;
  boundingBox: BoundingBox;
}

export interface AnnotationOverlayBox {
  badge: string;
  boundingBox: BoundingBox;
}

export interface LayoutInspectionResult {
  isBlank: boolean;
  horizontalOverflowPx: number;
  overflowTriggered: boolean;
  overflowCulprits: OverflowCulprit[];
  overflowUsedFallback: boolean;
  occludedCtas: OccludedCtaItem[];
  skippedCtas: string[];
  brokenImages: BrokenImageItem[];
  cleanScreenshotBuffer?: Buffer;
  annotatedScreenshotBuffer?: Buffer;
  screenshotCleanFile?: string;
  screenshotAnnotatedFile?: string;
}

export interface LayoutInspectOptions {
  viewportName: string;
  criticalSelectors?: string[];
  lang?: Language;
  outputDir?: string;
  captureScreenshots?: boolean;
}

export async function inspectViewportLayout(
  page: Page,
  options: LayoutInspectOptions,
): Promise<LayoutInspectionResult> {
  // Brief gentle scroll warmup to trigger first-screen lazy observers, then snap back to top
  await page
    .evaluate(async () => {
      const targetY = Math.min(Math.round(window.innerHeight * 0.5), 420);
      if (document.documentElement.scrollHeight > window.innerHeight + 20) {
        window.scrollTo(0, targetY);
        await new Promise((r) => setTimeout(r, 90));
        window.scrollTo(0, 0);
        await new Promise((r) => setTimeout(r, 50));
      } else {
        window.scrollTo(0, 0);
      }
    })
    .catch(() => {});

  const rawAnalysis = await page.evaluate(
    ({ criticalSelectors }) => {
      function describeElement(el: Element): string {
        const tag = el.tagName.toLowerCase();
        const testId = el.getAttribute('data-testid');
        if (testId) return `[data-testid='${testId}']`;
        if (el.id) return `#${el.id}`;
        const classAttr = typeof el.className === 'string' ? el.className.trim() : '';
        if (classAttr) {
          const classes = classAttr
            .split(/\s+/)
            .filter((c) => c && !c.startsWith('__'))
            .slice(0, 2);
          if (classes.length > 0) {
            return `.${classes.join('.')}`;
          }
        }
        return tag;
      }

      function toBox(rect: DOMRect): { x: number; y: number; width: number; height: number } {
        return {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      }

      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = window.innerHeight;
      const scrollW = Math.max(
        document.documentElement.scrollWidth,
        document.body ? document.body.scrollWidth : 0,
      );

      // 1. Blank page detection
      const bodyTextLen = (document.body?.innerText ?? '').trim().length;
      let visibleVisualCount = 0;
      if (document.body) {
        const visualNodes = document.body.querySelectorAll(
          'img, svg, canvas, video, iframe, button, input, a',
        );
        for (const n of visualNodes) {
          const r = n.getBoundingClientRect();
          const st = window.getComputedStyle(n);
          if (r.width > 4 && r.height > 4 && st.display !== 'none' && st.visibility !== 'hidden') {
            visibleVisualCount++;
            if (visibleVisualCount >= 2) break;
          }
        }
      }
      const isBlank = !document.body || (bodyTextLen === 0 && visibleVisualCount === 0);

      // 2. Horizontal overflow detection (strict dual-condition clipping + fixed offscreen drawer filter + fallback)
      const rawDiff = scrollW - vw;
      const overflowTriggered = rawDiff > 1;
      const horizontalOverflowPx = overflowTriggered ? Math.round(rawDiff) : 0;

      const culpritCandidates: Array<{
        el: Element;
        selector: string;
        overflowPx: number;
        boundingBox: { x: number; y: number; width: number; height: number };
        inFirstFold: boolean;
      }> = [];

      if (overflowTriggered && document.body) {
        const allNodes = document.body.querySelectorAll('*');
        for (const el of allNodes) {
          const tag = el.tagName.toLowerCase();
          if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') {
            continue;
          }
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') continue;

          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0 || rect.right <= vw + 1) continue;

          let excluded = false;
          let curr: Element | null = el;
          while (curr && curr !== document.documentElement) {
            const cStyle = window.getComputedStyle(curr);
            const cRect = curr.getBoundingClientRect();

            // Rule A: Fixed offscreen drawer moved outside viewport via transform
            if (cStyle.position === 'fixed' && cStyle.transform && cStyle.transform !== 'none') {
              if (cRect.left >= vw - 1 || cRect.right <= 1) {
                excluded = true;
                break;
              }
            }

            // Rule B: Ancestor clips/scrolls overflowX AND ancestor itself stays within viewport width
            if (curr !== el) {
              if (
                /(hidden|clip|scroll|auto)/.test(cStyle.overflowX) &&
                cRect.right <= vw + 1
              ) {
                excluded = true;
                break;
              }
            }

            curr = curr.parentElement;
          }

          if (!excluded) {
            culpritCandidates.push({
              el,
              selector: describeElement(el),
              overflowPx: Math.round(rect.right - vw),
              boundingBox: toBox(rect),
              inFirstFold: rect.top < vh && rect.bottom > 0,
            });
          }
        }
      }

      // Deduplicate ancestor/descendant pairs:
      // 1) If a descendant overflows at least as far as its ancestor, the ancestor only wrapped it -> drop ancestor.
      // 2) If an ancestor overflows strictly further than its descendant (e.g. a 438px bar with padded children),
      //    the ancestor itself is the fixed-width root culprit -> drop the inner child.
      const withoutWrappingAncestors = culpritCandidates.filter(
        (cand) =>
          !culpritCandidates.some(
            (other) =>
              other.el !== cand.el &&
              cand.el.contains(other.el) &&
              other.overflowPx >= cand.overflowPx - 1,
          ),
      );
      const filteredCulprits = withoutWrappingAncestors.filter(
        (cand) =>
          !withoutWrappingAncestors.some(
            (anc) =>
              anc.el !== cand.el &&
              anc.el.contains(cand.el) &&
              anc.overflowPx > cand.overflowPx,
          ),
      );
      filteredCulprits.sort((a, b) => b.overflowPx - a.overflowPx);

      const overflowCulprits = filteredCulprits.slice(0, 3).map((c) => ({
        selector: c.selector,
        overflowPx: c.overflowPx,
        boundingBox: c.boundingBox,
        inFirstFold: c.inFirstFold,
      }));
      const overflowUsedFallback = overflowTriggered && overflowCulprits.length === 0;

      // 3. CTA occlusion detection (5-point 20%-inset sampling + recursive Shadow DOM piercing)
      function collectCtasWithShadow(root: Document | ShadowRoot): Element[] {
        const collected: Element[] = [];
        const selector =
          'button, [role="button"], input[type="submit"], a[class*="btn"], a[class*="cta"], a[class*="button"]';
        for (const item of root.querySelectorAll(selector)) {
          collected.push(item);
        }
        for (const node of root.querySelectorAll('*')) {
          if (node.shadowRoot) {
            collected.push(...collectCtasWithShadow(node.shadowRoot));
          }
        }
        return collected;
      }

      function querySelectorSupported(sel: string): Element[] {
        // Basic CSS selector query; Playwright pseudo selectors like :has-text(...) handled below
        const hasTextMatch = sel.match(/^([a-zA-Z0-9._#[\]='"-]*):has-text\(['"](.+)['"]\)$/);
        if (hasTextMatch) {
          const baseSel = hasTextMatch[1] || '*';
          const needle = hasTextMatch[2]!.toLowerCase();
          return Array.from(document.querySelectorAll(baseSel)).filter((n) =>
            (n.textContent ?? '').toLowerCase().includes(needle),
          );
        }
        try {
          return Array.from(document.querySelectorAll(sel));
        } catch {
          return [];
        }
      }

      const candidateSet = new Set<Element>();
      for (const crit of criticalSelectors) {
        for (const matched of querySelectorSupported(crit)) {
          candidateSet.add(matched);
        }
      }
      for (const heuristic of collectCtasWithShadow(document)) {
        candidateSet.add(heuristic);
      }

      function deepElementFromPoint(x: number, y: number): Element | null {
        let hit = document.elementFromPoint(x, y);
        const visited = new Set<Element>();
        while (hit && hit.shadowRoot && !visited.has(hit)) {
          visited.add(hit);
          const inner = hit.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner === hit) break;
          hit = inner;
        }
        return hit;
      }

      function isRelatedNode(target: Element, hit: Element | null): boolean {
        if (!hit) return false;
        if (hit === target || target.contains(hit) || hit.contains(target)) return true;
        // Walk across ShadowRoot host boundaries from hit upward
        let curr: Node | null = hit;
        while (curr) {
          if (curr === target) return true;
          if (curr.parentElement) {
            curr = curr.parentElement;
          } else {
            const root = curr.getRootNode();
            curr = root instanceof ShadowRoot ? root.host : null;
          }
        }
        return false;
      }

      const skippedCtas: string[] = [];
      const occludedCtas: Array<{
        selector: string;
        label: string;
        occluderSelector: string;
        occludedPoints: number;
        totalPoints: number;
        occlusionRatio: string;
        inFirstFold: boolean;
        boundingBox: { x: number; y: number; width: number; height: number };
      }> = [];

      for (const btn of candidateSet) {
        const sel = describeElement(btn);
        const st = window.getComputedStyle(btn);
        const initialRect = btn.getBoundingClientRect();
        if (
          st.display === 'none' ||
          st.visibility === 'hidden' ||
          parseFloat(st.opacity || '1') === 0 ||
          initialRect.width < 8 ||
          initialRect.height < 8
        ) {
          skippedCtas.push(sel);
          continue;
        }

        const originallyInFirstFold =
          initialRect.top >= 0 &&
          initialRect.bottom <= vh &&
          initialRect.left >= 0 &&
          initialRect.right <= vw;

        if (!originallyInFirstFold) {
          btn.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
        }

        const rect = btn.getBoundingClientRect();
        const x1 = rect.left + rect.width * 0.2;
        const x2 = rect.left + rect.width * 0.8;
        const xc = rect.left + rect.width * 0.5;
        const y1 = rect.top + rect.height * 0.2;
        const y2 = rect.top + rect.height * 0.8;
        const yc = rect.top + rect.height * 0.5;

        const points = [
          { x: x1, y: y1, isCenter: false },
          { x: x2, y: y1, isCenter: false },
          { x: xc, y: yc, isCenter: true },
          { x: x1, y: y2, isCenter: false },
          { x: x2, y: y2, isCenter: false },
        ].filter((pt) => pt.x >= 0 && pt.x < vw && pt.y >= 0 && pt.y < vh);

        if (points.length >= 3) {
          let occludedPoints = 0;
          let centerOccluded = false;
          let firstOccluder: Element | null = null;

          for (const pt of points) {
            const hit = deepElementFromPoint(pt.x, pt.y);
            if (!isRelatedNode(btn, hit)) {
              occludedPoints++;
              if (pt.isCenter) centerOccluded = true;
              if (!firstOccluder && hit) firstOccluder = hit;
            }
          }

          if (occludedPoints >= 2 || centerOccluded) {
            const pct = Math.round((occludedPoints / points.length) * 100);
            const rawText = (
              btn.textContent ||
              btn.getAttribute('aria-label') ||
              (btn as HTMLInputElement).value ||
              sel
            )
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 40);

            occludedCtas.push({
              selector: sel,
              label: rawText || sel,
              occluderSelector: firstOccluder ? describeElement(firstOccluder) : 'overlay',
              occludedPoints,
              totalPoints: points.length,
              occlusionRatio: `${pct}% (${occludedPoints}/${points.length})`,
              inFirstFold: originallyInFirstFold,
              boundingBox: toBox(originallyInFirstFold ? rect : initialRect),
            });
          }
        }

        if (!originallyInFirstFold) {
          window.scrollTo(0, 0);
        }
      }

      window.scrollTo(0, 0);

      // 4. Broken image detection
      const brokenImages: Array<{
        selector: string;
        rawSrc: string;
        inFirstFold: boolean;
        boundingBox: { x: number; y: number; width: number; height: number };
      }> = [];

      for (const img of document.querySelectorAll('img')) {
        const st = window.getComputedStyle(img);
        const rect = img.getBoundingClientRect();
        if (
          st.display === 'none' ||
          st.visibility === 'hidden' ||
          rect.width <= 0 ||
          rect.height <= 0
        ) {
          continue;
        }
        const src = img.currentSrc || img.getAttribute('src') || '';
        if (!src) continue;
        if (img.complete && img.naturalWidth === 0) {
          brokenImages.push({
            selector: describeElement(img),
            rawSrc: src,
            inFirstFold: rect.top < vh && rect.bottom > 0,
            boundingBox: toBox(rect),
          });
        }
      }

      return {
        isBlank,
        horizontalOverflowPx,
        overflowTriggered,
        overflowCulprits,
        overflowUsedFallback,
        occludedCtas,
        skippedCtas,
        brokenImages,
      };
    },
    { criticalSelectors: options.criticalSelectors ?? [] },
  );

  const brokenImages: BrokenImageItem[] = rawAnalysis.brokenImages.map((b) => ({
    selector: b.selector,
    redactedSrc: redactUrl(b.rawSrc),
    inFirstFold: b.inFirstFold,
    boundingBox: b.boundingBox,
  }));

  let cleanScreenshotBuffer: Buffer | undefined;
  let annotatedScreenshotBuffer: Buffer | undefined;
  let screenshotCleanFile: string | undefined;
  let screenshotAnnotatedFile: string | undefined;

  if (options.captureScreenshots !== false) {
    cleanScreenshotBuffer = await page.screenshot({
      type: 'jpeg',
      quality: 72,
      fullPage: false,
    });

    const overlayBoxes: AnnotationOverlayBox[] = [];
    for (const c of rawAnalysis.overflowCulprits) {
      if (c.inFirstFold) {
        overlayBoxes.push({
          badge: `OVERFLOW +${c.overflowPx}px`,
          boundingBox: c.boundingBox,
        });
      }
    }
    for (const occ of rawAnalysis.occludedCtas) {
      if (occ.inFirstFold) {
        overlayBoxes.push({
          badge: `OCCLUDED ${occ.occlusionRatio}`,
          boundingBox: occ.boundingBox,
        });
      }
    }
    for (const img of brokenImages) {
      if (img.inFirstFold) {
        overlayBoxes.push({
          badge: 'BROKEN IMG',
          boundingBox: img.boundingBox,
        });
      }
    }

    if (overlayBoxes.length > 0) {
      await injectRedBoxAnnotations(page, overlayBoxes);
      annotatedScreenshotBuffer = await page.screenshot({
        type: 'jpeg',
        quality: 74,
        fullPage: false,
      });
      await removeRedBoxAnnotations(page);
    } else {
      annotatedScreenshotBuffer = cleanScreenshotBuffer;
    }

    if (options.outputDir) {
      await mkdir(options.outputDir, { recursive: true });
      const cleanName = `${options.viewportName}-clean.jpg`;
      const annotatedName = `${options.viewportName}-annotated.jpg`;
      await writeFile(join(options.outputDir, cleanName), cleanScreenshotBuffer);
      await writeFile(join(options.outputDir, annotatedName), annotatedScreenshotBuffer);
      screenshotCleanFile = cleanName;
      screenshotAnnotatedFile = annotatedName;
    }
  }

  return {
    isBlank: rawAnalysis.isBlank,
    horizontalOverflowPx: rawAnalysis.horizontalOverflowPx,
    overflowTriggered: rawAnalysis.overflowTriggered,
    overflowCulprits: rawAnalysis.overflowCulprits,
    overflowUsedFallback: rawAnalysis.overflowUsedFallback,
    occludedCtas: rawAnalysis.occludedCtas,
    skippedCtas: rawAnalysis.skippedCtas,
    brokenImages,
    cleanScreenshotBuffer,
    annotatedScreenshotBuffer,
    screenshotCleanFile,
    screenshotAnnotatedFile,
  };
}

async function injectRedBoxAnnotations(
  page: Page,
  boxes: AnnotationOverlayBox[],
): Promise<void> {
  await page
    .evaluate((items) => {
      const existing = document.getElementById('__preflight_annotation_overlay__');
      if (existing) existing.remove();

      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = window.innerHeight;

      const root = document.createElement('div');
      root.id = '__preflight_annotation_overlay__';
      root.style.cssText =
        'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';

      items.forEach((item, idx) => {
        const left = Math.max(2, Math.min(vw - 24, item.boundingBox.x));
        const top = Math.max(2, Math.min(vh - 24, item.boundingBox.y));
        const right = Math.min(vw - 2, item.boundingBox.x + item.boundingBox.width);
        const bottom = Math.min(vh - 2, item.boundingBox.y + item.boundingBox.height);
        const width = Math.max(20, right - left);
        const height = Math.max(20, bottom - top);

        const box = document.createElement('div');
        // >= 3px #EF4444 stroke and >= 14px badge font per Section 6.3 video spec
        box.style.cssText = [
          'position:fixed',
          `left:${left}px`,
          `top:${top}px`,
          `width:${width}px`,
          `height:${height}px`,
          'border:3px solid #EF4444',
          'background:rgba(239,68,68,0.14)',
          'border-radius:6px',
          'box-sizing:border-box',
        ].join(';');

        const badge = document.createElement('div');
        const placeInside = top < 28;
        badge.textContent = `#${idx + 1} ${item.badge}`;
        badge.style.cssText = [
          'position:absolute',
          'left:-3px',
          placeInside ? 'top:2px' : 'top:-26px',
          'background:#EF4444',
          'color:#FFFFFF',
          'font:700 14px/18px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
          'padding:3px 8px',
          'border-radius:4px',
          'white-space:nowrap',
          'box-shadow:0 2px 6px rgba(0,0,0,0.35)',
        ].join(';');

        box.appendChild(badge);
        root.appendChild(box);
      });

      document.body.appendChild(root);
    }, boxes)
    .catch(() => {});
}

async function removeRedBoxAnnotations(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      document.getElementById('__preflight_annotation_overlay__')?.remove();
    })
    .catch(() => {});
}
