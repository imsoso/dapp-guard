import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { BoundingBox, Language } from '../types.js';
import { evaluateInPage } from '../utils/page-eval.js';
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
  partialTimedOut?: boolean;
  pageWedged?: boolean;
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
  deadlineMs?: number;
}

async function captureViewportJpegResilient(
  page: Page,
  quality: number,
  timeoutMs = 1100,
): Promise<Buffer | undefined> {
  const boundedTimeout = Math.max(120, timeoutMs);
  try {
    return await page.screenshot({
      type: 'jpeg',
      quality,
      fullPage: false,
      animations: 'disabled',
      timeout: boundedTimeout,
    });
  } catch {
    // Fallback to raw CDP captureScreenshot when Playwright's font-ready barrier stalls on slow third-party web fonts
    try {
      const cdp = await page.context().newCDPSession(page);
      try {
        const res = (await Promise.race([
          cdp.send('Page.captureScreenshot', {
            format: 'jpeg',
            quality,
            captureBeyondViewport: false,
          }),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('CDP screenshot timeout')), 450)),
        ])) as { data: string };
        return Buffer.from(res.data, 'base64');
      } finally {
        await cdp.detach().catch(() => {});
      }
    } catch {
      return undefined;
    }
  }
}

export async function inspectViewportLayout(
  page: Page,
  options: LayoutInspectOptions,
): Promise<LayoutInspectionResult> {
  const hardDeadline = options.deadlineMs ?? Date.now() + 2800;
  const remainingMs = () => Math.max(0, hardDeadline - Date.now());
  let partialTimedOut = false;

  if (remainingMs() <= 80) {
    return {
      isBlank: false,
      horizontalOverflowPx: 0,
      overflowTriggered: false,
      overflowCulprits: [],
      overflowUsedFallback: false,
      occludedCtas: [],
      skippedCtas: [],
      brokenImages: [],
      partialTimedOut: true,
    };
  }

  // Brief gentle scroll warmup to trigger first-screen lazy observers, then snap back to top
  if (remainingMs() > 450) {
    await Promise.race([
      evaluateInPage(page, async () => {
        const targetY = Math.min(Math.round(window.innerHeight * 0.5), 420);
        if (document.documentElement.scrollHeight > window.innerHeight + 20) {
          window.scrollTo(0, targetY);
          await new Promise((r) => setTimeout(r, 90));
          window.scrollTo(0, 0);
          await new Promise((r) => setTimeout(r, 60));
        } else {
          window.scrollTo(0, 0);
        }
      }).catch(() => {}),
      new Promise<void>((r) => setTimeout(r, Math.min(260, remainingMs() - 200))),
    ]);
  }

  // Pass 1 (strictly at scrollY = 0, no below-the-fold scrolling):
  // Evaluates blank state, horizontal overflow, broken images, and FIRST-FOLD CTA occlusions
  // so clean/annotated first-fold screenshots never suffer scroll-triggered hero fade-outs.
  const pass1Budget = Math.max(120, Math.min(1800, remainingMs()));
  let pass1Timer: NodeJS.Timeout | undefined;
  const firstPass = await Promise.race([
    evaluateInPage(
      page,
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

      function toBox(rect: { left: number; top: number; width: number; height: number }): {
        x: number;
        y: number;
        width: number;
        height: number;
      } {
        return {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      }

      function getParentAcrossShadow(node: Element): Element | null {
        if (node.parentElement) return node.parentElement;
        const root = node.getRootNode();
        return root instanceof ShadowRoot ? root.host : null;
      }

      function isInsideDecorativeIllustration(el: Element): boolean {
        let cur: Element | null = getParentAcrossShadow(el);
        while (cur && cur !== document.body && cur !== document.documentElement) {
          const role = cur.getAttribute('role');
          if (role === 'presentation' || role === 'img') return true;
          const cls = typeof cur.className === 'string' ? cur.className : '';
          if (/(?:^|[\s_-])(illustration|mockup|demo-stage)(?:$|[\s_-])/i.test(cls)) {
            return true;
          }
          cur = getParentAcrossShadow(cur);
        }
        return false;
      }

      /**
       * Checks whether a CTA is effectively visible and interactive to a real user by walking
       * its full ancestor chain (catching ancestor opacity:0, pointer-events:none, aria-hidden,
       * inert, [hidden], and zero-area overflow:hidden/clip collapsed containers).
       */
      function getEffectiveVisibleRect(btn: Element): {
        visible: boolean;
        left: number;
        top: number;
        right: number;
        bottom: number;
        width: number;
        height: number;
      } {
        const selfStyle = window.getComputedStyle(btn);
        const rawRect = btn.getBoundingClientRect();
        const empty = {
          visible: false,
          left: rawRect.left,
          top: rawRect.top,
          right: rawRect.right,
          bottom: rawRect.bottom,
          width: 0,
          height: 0,
        };

        if (
          (btn as HTMLButtonElement).disabled ||
          btn.getAttribute('aria-disabled') === 'true' ||
          selfStyle.pointerEvents === 'none' ||
          rawRect.width < 8 ||
          rawRect.height < 8
        ) {
          return empty;
        }

        let visLeft = rawRect.left;
        let visTop = rawRect.top;
        let visRight = rawRect.right;
        let visBottom = rawRect.bottom;

        let curr: Element | null = btn;
        while (curr && curr !== document.documentElement) {
          if (
            curr.hasAttribute('hidden') ||
            curr.hasAttribute('inert') ||
            curr.getAttribute('aria-hidden') === 'true'
          ) {
            return empty;
          }
          const st = window.getComputedStyle(curr);
          if (
            st.display === 'none' ||
            st.visibility === 'hidden' ||
            st.visibility === 'collapse' ||
            parseFloat(st.opacity || '1') <= 0.05
          ) {
            return empty;
          }

          if (curr !== btn && curr !== document.body) {
            const cRect = curr.getBoundingClientRect();
            if (/(hidden|clip|scroll|auto)/.test(st.overflowX)) {
              visLeft = Math.max(visLeft, cRect.left);
              visRight = Math.min(visRight, cRect.right);
            }
            if (/(hidden|clip|scroll|auto)/.test(st.overflowY)) {
              visTop = Math.max(visTop, cRect.top);
              visBottom = Math.min(visBottom, cRect.bottom);
            }
            if (visRight - visLeft < 8 || visBottom - visTop < 8) {
              return empty;
            }
          }

          curr = getParentAcrossShadow(curr);
        }

        const width = visRight - visLeft;
        const height = visBottom - visTop;
        if (width < 8 || height < 8) return empty;

        return {
          visible: true,
          left: visLeft,
          top: visTop,
          right: visRight,
          bottom: visBottom,
          width,
          height,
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

      // 3. CTA discovery + FIRST-FOLD 5-point occlusion sampling (without scrolling page)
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

      const explicitSet = new Set<Element>();
      for (const crit of criticalSelectors) {
        for (const matched of querySelectorSupported(crit)) {
          explicitSet.add(matched);
        }
      }

      const candidateSet = new Set<Element>(explicitSet);
      for (const heuristic of collectCtasWithShadow(document)) {
        if (!explicitSet.has(heuristic) && isInsideDecorativeIllustration(heuristic)) {
          continue;
        }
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
      let belowFoldIdx = 0;

      for (const btn of candidateSet) {
        const sel = describeElement(btn);
        const vis = getEffectiveVisibleRect(btn);
        if (!vis.visible) {
          skippedCtas.push(sel);
          continue;
        }

        const originallyInFirstFold =
          vis.top >= 0 &&
          vis.bottom <= vh &&
          vis.left >= 0 &&
          vis.right <= vw;

        if (!originallyInFirstFold) {
          // Cap below-the-fold heuristic checks to 24 (always keeping 100% of explicit criticalSelectors)
          if (explicitSet.has(btn) || belowFoldIdx < 24) {
            belowFoldIdx++;
            btn.setAttribute('data-preflight-bf-cta', String(belowFoldIdx));
          }
          continue;
        }

        const x1 = vis.left + vis.width * 0.2;
        const x2 = vis.left + vis.width * 0.8;
        const xc = vis.left + vis.width * 0.5;
        const y1 = vis.top + vis.height * 0.2;
        const y2 = vis.top + vis.height * 0.8;
        const yc = vis.top + vis.height * 0.5;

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
              inFirstFold: true,
              boundingBox: toBox(vis),
            });
          }
        }
      }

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
        belowFoldCount: belowFoldIdx,
      };
    },
    { criticalSelectors: options.criticalSelectors ?? [] },
    ),
    new Promise<null>((resolveTimeout) => {
      pass1Timer = setTimeout(() => resolveTimeout(null), pass1Budget);
    }),
  ]).finally(() => {
    if (pass1Timer) clearTimeout(pass1Timer);
  });

  if (!firstPass) {
    // Renderer main thread hung during DOM evaluation; mark pageWedged so Stage C won't mutate page concurrently
    return {
      isBlank: false,
      horizontalOverflowPx: 0,
      overflowTriggered: false,
      overflowCulprits: [],
      overflowUsedFallback: false,
      occludedCtas: [],
      skippedCtas: [],
      brokenImages: [],
      partialTimedOut: true,
      pageWedged: true,
    };
  }

  const brokenImages: BrokenImageItem[] = firstPass.brokenImages.map((b) => ({
    selector: b.selector,
    redactedSrc: redactUrl(b.rawSrc),
    inFirstFold: b.inFirstFold,
    boundingBox: b.boundingBox,
  }));

  let cleanScreenshotBuffer: Buffer | undefined;
  let annotatedScreenshotBuffer: Buffer | undefined;
  let screenshotCleanFile: string | undefined;
  let screenshotAnnotatedFile: string | undefined;

  // Capture first-fold screenshots BEFORE scrolling down to below-the-fold CTAs
  if (options.captureScreenshots !== false) {
    if (remainingMs() > 140) {
      cleanScreenshotBuffer = await captureViewportJpegResilient(
        page,
        72,
        Math.min(1100, remainingMs() - 60),
      );
    } else {
      partialTimedOut = true;
    }

    const overlayBoxes: AnnotationOverlayBox[] = [];
    for (const c of firstPass.overflowCulprits) {
      if (c.inFirstFold) {
        overlayBoxes.push({
          badge: `OVERFLOW +${c.overflowPx}px`,
          boundingBox: c.boundingBox,
        });
      }
    }
    for (const occ of firstPass.occludedCtas) {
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

    if (overlayBoxes.length > 0 && cleanScreenshotBuffer && remainingMs() > 180) {
      try {
        await injectRedBoxAnnotations(page, overlayBoxes);
        annotatedScreenshotBuffer =
          (await captureViewportJpegResilient(
            page,
            74,
            Math.min(900, Math.max(120, remainingMs() - 60)),
          )) ?? cleanScreenshotBuffer;
      } finally {
        await removeRedBoxAnnotations(page);
      }
    } else {
      if (overlayBoxes.length > 0 && remainingMs() <= 180) {
        partialTimedOut = true;
      }
      annotatedScreenshotBuffer = cleanScreenshotBuffer;
    }

    if (options.outputDir && cleanScreenshotBuffer && annotatedScreenshotBuffer) {
      await mkdir(options.outputDir, { recursive: true });
      const cleanName = `${options.viewportName}-clean.jpg`;
      const annotatedName = `${options.viewportName}-annotated.jpg`;
      await writeFile(join(options.outputDir, cleanName), cleanScreenshotBuffer);
      await writeFile(join(options.outputDir, annotatedName), annotatedScreenshotBuffer);
      screenshotCleanFile = cleanName;
      screenshotAnnotatedFile = annotatedName;
    }
  }

  // Pass 2 (bounded by remaining layout deadline so below-fold sampling never drops first-fold results or screenshots):
  let belowFoldOccluded: OccludedCtaItem[] = [];
  if (firstPass.belowFoldCount > 0) {
    const pass2Budget = Math.min(600, remainingMs() - 50);
    if (pass2Budget <= 80) {
      partialTimedOut = true;
    } else {
      let pass2Timer: NodeJS.Timeout | undefined;
      const pass2Res = await Promise.race([
        evaluateInPage(page, () => {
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
              if (classes.length > 0) return `.${classes.join('.')}`;
            }
            return tag;
          }

          function getParentAcrossShadow(node: Element): Element | null {
            if (node.parentElement) return node.parentElement;
            const root = node.getRootNode();
            return root instanceof ShadowRoot ? root.host : null;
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

          const vw = document.documentElement.clientWidth || window.innerWidth;
          const vh = window.innerHeight;
          const nodes = Array.from(document.querySelectorAll('[data-preflight-bf-cta]'));
          const found: Array<{
            selector: string;
            label: string;
            occluderSelector: string;
            occludedPoints: number;
            totalPoints: number;
            occlusionRatio: string;
            inFirstFold: boolean;
            boundingBox: { x: number; y: number; width: number; height: number };
          }> = [];

          for (const btn of nodes) {
            const initialRect = btn.getBoundingClientRect();
            btn.removeAttribute('data-preflight-bf-cta');
            btn.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });

            const rawRect = btn.getBoundingClientRect();
            let visLeft = rawRect.left;
            let visTop = rawRect.top;
            let visRight = rawRect.right;
            let visBottom = rawRect.bottom;
            let clippedOut = false;
            let cur: Element | null = getParentAcrossShadow(btn);
            while (cur && cur !== document.body && cur !== document.documentElement) {
              const st = window.getComputedStyle(cur);
              const cr = cur.getBoundingClientRect();
              if (/(hidden|clip|scroll|auto)/.test(st.overflowX)) {
                visLeft = Math.max(visLeft, cr.left);
                visRight = Math.min(visRight, cr.right);
              }
              if (/(hidden|clip|scroll|auto)/.test(st.overflowY)) {
                visTop = Math.max(visTop, cr.top);
                visBottom = Math.min(visBottom, cr.bottom);
              }
              if (visRight - visLeft < 8 || visBottom - visTop < 8) {
                clippedOut = true;
                break;
              }
              cur = getParentAcrossShadow(cur);
            }
            if (clippedOut) continue;

            const w = visRight - visLeft;
            const h = visBottom - visTop;
            const points = [
              { x: visLeft + w * 0.2, y: visTop + h * 0.2, isCenter: false },
              { x: visLeft + w * 0.8, y: visTop + h * 0.2, isCenter: false },
              { x: visLeft + w * 0.5, y: visTop + h * 0.5, isCenter: true },
              { x: visLeft + w * 0.2, y: visTop + h * 0.8, isCenter: false },
              { x: visLeft + w * 0.8, y: visTop + h * 0.8, isCenter: false },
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
                const sel = describeElement(btn);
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
                found.push({
                  selector: sel,
                  label: rawText || sel,
                  occluderSelector: firstOccluder ? describeElement(firstOccluder) : 'overlay',
                  occludedPoints,
                  totalPoints: points.length,
                  occlusionRatio: `${pct}% (${occludedPoints}/${points.length})`,
                  inFirstFold: false,
                  boundingBox: {
                    x: Math.round(initialRect.left),
                    y: Math.round(initialRect.top),
                    width: Math.round(initialRect.width),
                    height: Math.round(initialRect.height),
                  },
                });
              }
            }
          }

          window.scrollTo(0, 0);
          return found;
        }).catch(() => []),
        new Promise<null>((resolveTimeout) => {
          pass2Timer = setTimeout(() => resolveTimeout(null), pass2Budget);
        }),
      ]).finally(() => {
        if (pass2Timer) clearTimeout(pass2Timer);
      });

      if (pass2Res === null) {
        partialTimedOut = true;
      } else {
        belowFoldOccluded = pass2Res;
      }
    }
  }

  return {
    isBlank: firstPass.isBlank,
    horizontalOverflowPx: firstPass.horizontalOverflowPx,
    overflowTriggered: firstPass.overflowTriggered,
    overflowCulprits: firstPass.overflowCulprits,
    overflowUsedFallback: firstPass.overflowUsedFallback,
    occludedCtas: [...firstPass.occludedCtas, ...belowFoldOccluded],
    skippedCtas: firstPass.skippedCtas,
    brokenImages,
    partialTimedOut,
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
  await evaluateInPage(
    page,
    (items) => {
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
  await evaluateInPage(page, () => {
    document.getElementById('__preflight_annotation_overlay__')?.remove();
  }).catch(() => {});
}
