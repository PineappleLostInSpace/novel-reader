// ==UserScript==
// @name         NovelPhoenix & Royal Road E-Ink Reader (Scroll UI Test)
// @namespace    viwoods-reader
// @version      0.49.0
// @updateURL    https://raw.githubusercontent.com/PineappleLostInSpace/novel-reader/main/reader.user.js
// @downloadURL  https://raw.githubusercontent.com/PineappleLostInSpace/novel-reader/main/reader.user.js
// @description  NovelPhoenix, Royal Road and InkSerial. Paged reading with a single compact native-scroll toolbar, Aa in toolbar or one-second center hold in fullscreen, double-tap center for fullscreen.
// @author       OpenAI
// @match        https://novelphoenix.com/*
// @match        https://www.novelphoenix.com/*
// @match        https://www.royalroad.com/fiction/*/chapter/*
// @match        https://royalroad.com/fiction/*/chapter/*
// @include      https://novelphoenix.com/*
// @include      https://www.novelphoenix.com/*
// @include      https://www.royalroad.com/fiction/*/chapter/*
// @include      https://royalroad.com/fiction/*/chapter/*
// @match        https://inkserial.live/novels/*/chapter/*
// @match        https://www.inkserial.live/novels/*/chapter/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  if (window.top !== window.self) return;
  if (document.getElementById('nper-root')) return;

  const isInk = /^(?:www\.)?inkserial\.live$/i.test(location.hostname);
  const inkChapter = isInk && location.pathname.match(/^(\/novels\/[^/]+)\/chapter\/([^/]+)\/?$/);
  if (isInk && !inkChapter) return;
  const isRoyalRoad = /^(?:www\.)?royalroad\.com$/i.test(location.hostname);
  const royalRoadChapter = isRoyalRoad ? parseRoyalRoadChapter(location.pathname) : null;
  if (isRoyalRoad && !royalRoadChapter) return;

  const STORAGE_KEY = 'nper-settings-v11';
  const CHAPTER_LANDING_KEY = 'nper-chapter-landing-v1';
  const READING_POSITION_PREFIX = 'nper-reading-position-v1:';
  const SWIPE_ANIMATION_MS = 390;
  const FONT_FAMILIES = {
    sans:'Arial,Helvetica,sans-serif',
    system:'system-ui,-apple-system,"Segoe UI",sans-serif',
    verdana:'Verdana,Geneva,sans-serif',
    trebuchet:'"Trebuchet MS",Arial,sans-serif',
    georgia:'Georgia,"Times New Roman",serif',
    mono:'"Courier New",Courier,monospace'
  };
  const DEFAULTS = {
    fontSize: 25,
    fontSizeDefaultVersion: 35,
    lineHeight: 1.50,
    margin: 30,
    font: 'sans',
    showOriginalItalics: true,
    showOriginalBold: true,
    mode: 'paged',
    theme: 'white',
    boldness: 400,
    controlsHidden: false,
    pageTapMode: 'double',
    pageTurnDirection: 'right'
  };

  const normalProfile = loadSettings();
  const fullKey = STORAGE_KEY + '-fullscreen';
  let fullProfile = null;
  try {
    const saved = JSON.parse(localStorage.getItem(fullKey));
    if (saved) fullProfile = {...normalProfile, ...saved};
  } catch {}
  let settings = normalProfile;
  let contentBlocks = [];
  let prevUrl = null;
  let nextUrl = null;
  let uiVisible = !settings.controlsHidden;
  let layoutFrame = 0;
  let resizeFrame = 0;
  let positionSaveTimer = 0;
  let readerRotation = 0;
  let pendingOrientationAnchor = null;
  let readingPositionReady = false;
  let originalDocumentScroll = 0;
  let scrollBeforeFullscreen = 0;
  let wasNativeFullscreen = false;
  let readerEvents = null;
  let centreTapTimer = 0;
  const CENTRE_DOUBLE_TAP_MS = 360;

  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
      const loaded = { ...DEFAULTS, ...saved };
      // Apply the requested 25px starting size once on upgrade, then keep
      // subsequent font choices and all other existing preferences.
      if (saved.fontSizeDefaultVersion !== DEFAULTS.fontSizeDefaultVersion) {
        loaded.fontSize = DEFAULTS.fontSize;
        loaded.fontSizeDefaultVersion = DEFAULTS.fontSizeDefaultVersion;
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(loaded));
        } catch {}
      }
      return loaded;
    } catch {
      return { ...DEFAULTS };
    }
  }

  function saveSettings() {
    normalProfile.pageTurnDirection = settings.pageTurnDirection;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(normalProfile));
      if (fullProfile) localStorage.setItem(fullKey, JSON.stringify(fullProfile));
    } catch {}
  }

  function cleanText(value = '') {
    return value.replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, ' ').trim();
  }

  function stripWordCount(value = '') {
    return cleanText(value)
      .replace(/\s*\[\s*[\d\s.,]+\s+words?\s*\]\s*/gi, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  function isBoilerplate(text) {
    const t = text.toLowerCase();
    if (!t) return true;

    if (
      t === 'report' ||
      t === 'user comments' ||
      t === 'write comment' ||
      /^\[?\s*[\d\s,.]+\s+words?\s*\]?$/i.test(text) ||
      t === 'restore scroll position'
    ) {
      return true;
    }

    return [
      'share to your friends',
      'share to your friend',
      'tip: you can use left',
      'tap the middle of the screen',
      'if you find any errors',
      'please let us know',
      'novelphoenix does not store',
      'crafted with',
      'contact us',
      'privacy policy',
      'terms of service',
      'novel ranking',
      'latest chapters',
      'latest novels',
      'completed novels',
      'please read and apply the rules before posting a comment',
      'by sharing your comment, you agree to all the relevant terms'
    ].some(x => t.includes(x));
  }

  function scoreCandidate(el) {
    if (!el || !el.textContent) return -Infinity;

    const text = cleanText(el.textContent);
    if (text.length < 500) return -Infinity;

    const paragraphs = el.querySelectorAll('p').length;
    const headings = el.querySelectorAll('h2,h3,h4,h5').length;
    const controls = el.querySelectorAll('nav,footer,header,form,button,select,input,iframe,script').length;
    const links = [...el.querySelectorAll('a')];
    const linkText = links.reduce((n, a) => n + cleanText(a.textContent).length, 0);
    const linkRatio = linkText / Math.max(1, text.length);

    let score = Math.min(text.length, 50000);
    score += paragraphs * 550;
    score += headings * 80;
    score -= controls * 350;
    score -= linkRatio * text.length * 2.5;

    if (el.matches('article')) score += 2500;
    if (/(chapter|reading|content|entry|text|novel)/i.test(`${el.id} ${el.className}`)) score += 1800;
    if (el === document.body || el === document.documentElement) score -= 10000;

    return score;
  }

  function findContentRoot() {
    if (isInk) {
      const article = document.querySelector('.reader-shell article[data-reader-content], .reader-shell article.chapter-content');
      if (!article || article.closest('[hidden], [aria-hidden="true"]') ||
          !article.getClientRects().length || getComputedStyle(article).visibility !== 'visible' ||
          !article.innerText.trim()) return null;
      return article;
    }
    if (isRoyalRoad) {
      return document.querySelector('.chapter-inner.chapter-content') ||
        document.querySelector('.chapter-content, #chapter-content');
    }

    const preferred = [
      '[id*="chapter-content" i]',
      '[class*="chapter-content" i]',
      '[id*="chapter" i][class*="content" i]',
      '[class*="reading-content" i]',
      '[class*="chapter-body" i]',
      '[class*="entry-content" i]',
      'article',
      'main'
    ];

    const candidates = new Set();

    preferred.forEach(sel => {
      try {
        document.querySelectorAll(sel).forEach(el => candidates.add(el));
      } catch {}
    });

    document.querySelectorAll('article,main,section,div').forEach(el => {
      const textLen = cleanText(el.textContent).length;
      if (textLen >= 1000) candidates.add(el);
    });

    let best = null;
    let bestScore = -Infinity;
    for (const el of candidates) {
      const score = scoreCandidate(el);
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }

    return bestScore > 500 ? best : null;
  }

  function extractBlocks(root) {
    const lines = (root.innerText || root.textContent || '')
      .replace(/\r/g, '')
      .split(/\n+/)
      .map(cleanText)
      .filter(Boolean);

    return makeTextBlocks(root, (isRoyalRoad || isInk) ? lines : novelPhoenixStoryLines(lines));
  }

  function novelPhoenixStoryLines(lines) {
    /*
     * Use the rendered chapter text as the source of truth. This is important
     * because NovelPhoenix occasionally places a paragraph in spans or bare
     * text nodes instead of a normal <p>. A selector-only extractor can then
     * skip that paragraph even though it is visibly present on the page.
     *
     * To avoid the over-capture from v0.24, we explicitly trim the page header
     * before the story begins and stop completely when the chapter footer,
     * share/report area or comments begin.
     */
    const info = getChapterInfo();
    const bookTitle = stripWordCount(info.bookTitle || '').toLowerCase();
    const chapterTitle = stripWordCount(info.chapterTitle || '').toLowerCase();
    const chapterNumber = currentChapterNumber();

    const isWordCountLine = value =>
      /^\[?\s*[\d\s,.]+\s+words?\s*\]?$/i.test(value);

    const isChapterNumberLine = value => {
      const cleaned = cleanText(value);
      if (/^chapter\s+\d+(?:\.\d+)?\s*$/i.test(cleaned)) return true;
      if (chapterNumber !== null) {
        return cleaned.toLowerCase() === `chapter ${chapterNumber}`.toLowerCase();
      }
      return false;
    };

    const isChapterTitleLine = value => {
      const cleaned = stripWordCount(value).toLowerCase();
      if (!cleaned) return false;
      if (chapterTitle && cleaned === chapterTitle) return true;
      return /^chapter\s+\d+(?:\.\d+)?\s*[:\-–—].+/i.test(stripWordCount(value));
    };

    const isFrontMatterLine = value => {
      const cleaned = cleanText(value);
      const lower = stripWordCount(cleaned).toLowerCase();

      if (!cleaned) return true;
      if (bookTitle && lower === bookTitle) return true;
      if (isChapterTitleLine(cleaned)) return true;
      if (isChapterNumberLine(cleaned)) return true;
      if (isWordCountLine(cleaned)) return true;

      // NovelPhoenix may append the saved percentage, for example
      // "Restore scroll position 32%". Treat every such line as page UI.
      if (/^restore\s+scroll\s+position(?:\s+.*)?$/i.test(cleaned)) return true;

      return [
        'select',
        '[select]',
        'previous chapter',
        'next chapter'
      ].includes(cleaned.toLowerCase());
    };

    const isFooterStart = value => {
      const t = cleanText(value).toLowerCase();
      return (
        t === 'share to your friends' ||
        t === 'share to your friend' ||
        t.startsWith('tip: you can use left') ||
        t.startsWith('if you find any errors') ||
        t === 'report' ||
        t === 'user comments' ||
        t === 'write comment' ||
        t.startsWith('please read and apply the rules before posting a comment') ||
        t.startsWith('© novelphoenix')
      );
    };

    // Once the footer begins, everything after it belongs to the webpage UI,
    // not to the novel chapter. Cutting here is safer than trying to filter
    // those lines one by one.
    const footerIndex = lines.findIndex(isFooterStart);
    if (footerIndex >= 0) lines = lines.slice(0, footerIndex);

    // Remove all repeated title/word-count/navigation material at the start.
    // We deliberately only do this at the beginning so legitimate story text
    // later in the chapter can never be removed merely because it contains a
    // word such as "chapter" or "report".
    while (lines.length && (isFrontMatterLine(lines[0]) || isBoilerplate(lines[0]))) {
      lines.shift();
    }

    // NovelPhoenix can repeat the title block more than once with small UI
    // labels between copies. If the first real-looking line is still a title,
    // remove front matter until story prose starts.
    let guard = 0;
    while (lines.length && guard < 20) {
      guard += 1;
      const first = lines[0];
      if (isFrontMatterLine(first) || isBoilerplate(first)) {
        lines.shift();
        continue;
      }
      break;
    }

    return lines.filter(line => !isBoilerplate(line));
  }

  function makeTextBlocks(root, lines) {
    const headingTexts = new Set(
      [...root.querySelectorAll('h1,h2,h3,h4,h5,h6')]
        .map(el => cleanText(el.innerText || el.textContent || ''))
        .filter(Boolean)
    );

    const styledSource = collectStyledSource(root);
    let styleCursor = 0;

    const blocks = [];
    for (const line of lines) {
      const styled = lineStyleMarks(line, styledSource, styleCursor);
      styleCursor = styled.cursor;
      blocks.push({
        text:line,
        kind:headingTexts.has(line) ? 'heading' : 'p',
        marks:styled.marks
      });
    }

    if (isRoyalRoad || isInk) return blocks;

    // Only collapse exact adjacent duplicates. Do not globally deduplicate:
    // repeated sentences can be legitimate novel text.
    const deduped = [];
    for (const block of blocks) {
      const prev = deduped[deduped.length - 1];
      if (prev && prev.text === block.text && prev.kind === block.kind) continue;
      deduped.push(block);
    }

    return deduped;
  }

  function collectStyledSource(root) {
    // Keep only text and emphasis metadata. Never copy source HTML, attributes,
    // scripts or event handlers into the reader. The existing innerText-based
    // extraction remains authoritative for which chapter text is displayed.
    const chunks = [];
    const segments = [];
    let offset = 0;
    const visit = (node, inherited = 0) => {
      if (node.nodeType === 3) {
        const text = (node.nodeValue || '').replace(/\s/g, '');
        if (!text) return;
        chunks.push(text);
        const previous = segments[segments.length - 1];
        if (previous && previous.flags === inherited) previous.end += text.length;
        else segments.push({ start:offset, end:offset + text.length, flags:inherited });
        offset += text.length;
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toUpperCase();
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|INPUT|TEXTAREA|SELECT|BUTTON)$/.test(tag)) return;
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return;
      const italic = /^(I|EM)$/.test(tag) || /^(italic|oblique)/.test(style.fontStyle);
      const bold = /^(B|STRONG)$/.test(tag) || style.fontWeight === 'bold' || Number(style.fontWeight) >= 600;
      const flags = (italic ? 1 : 0) | (bold ? 2 : 0);
      for (const child of node.childNodes) visit(child, flags);
    };
    visit(root);
    return { text:chunks.join(''), segments };
  }

  function lineStyleMarks(text, source, cursor) {
    const compact = text.replace(/\s/g, '');
    const found = source.text.indexOf(compact, cursor);
    if (found < 0 || !compact) return { marks:[], cursor };
    const marks = [];
    let segmentIndex = 0;
    let high = source.segments.length;
    while (segmentIndex < high) {
      const mid = Math.floor((segmentIndex + high) / 2);
      if (source.segments[mid].end <= found) segmentIndex = mid + 1;
      else high = mid;
    }
    let sourceIndex = found;
    for (let index = 0; index < text.length; index += 1) {
      if (/\s/.test(text[index])) continue;
      while (segmentIndex < source.segments.length && source.segments[segmentIndex].end <= sourceIndex) segmentIndex += 1;
      const flags = source.segments[segmentIndex]?.flags || 0;
      if (flags) {
        const previous = marks[marks.length - 1];
        if (previous && previous.flags === flags && !text.slice(previous.end, index).trim()) previous.end = index + 1;
        else marks.push({ start:index, end:index + 1, flags });
      }
      sourceIndex += 1;
    }
    return { marks, cursor:found + compact.length };
  }

  function renderBlockText(element, block, text, start) {
    if (!block.marks?.length || !text) {
      element.textContent = text;
      return;
    }
    const fragment = document.createDocumentFragment();
    let offset = 0;
    for (const mark of block.marks) {
      const left = Math.max(start, mark.start) - start;
      const right = Math.min(start + text.length, mark.end) - start;
      if (right <= left) continue;
      if (left > offset) fragment.appendChild(document.createTextNode(text.slice(offset, left)));
      const span = document.createElement('span');
      span.className = 'nper-source-run' +
        (mark.flags & 1 ? ' nper-source-italic' : '') +
        (mark.flags & 2 ? ' nper-source-bold' : '');
      span.textContent = text.slice(left, right);
      fragment.appendChild(span);
      offset = right;
    }
    if (offset < text.length) fragment.appendChild(document.createTextNode(text.slice(offset)));
    element.replaceChildren(fragment);
  }

  function readingFontFamily() {
    return Object.prototype.hasOwnProperty.call(FONT_FAMILIES, settings.font)
      ? FONT_FAMILIES[settings.font] : FONT_FAMILIES.sans;
  }

  function getChapterInfo() {
    if (isInk) {
      const shell = document.querySelector('.reader-shell');
      const bookTitle = cleanText(shell.dataset.workTitle || shell.querySelector('a.small-link')?.textContent?.replace(/^←\s*/, '') || 'InkSerial');
      const number = cleanText(shell.querySelector('.chapter-heading .kicker')?.textContent || 'Chapter ' + inkChapter[2]);
      const title = cleanText(shell.querySelector('.chapter-heading h1')?.textContent || '');
      return {bookTitle, chapterTitle: !title || title.startsWith(number) ? title || number : number + ' — ' + title};
    }
    if (isRoyalRoad) {
      const docTitle = document.title.replace(/\s*\|\s*Royal Road\s*$/i, '').trim();
      const separator = docTitle.lastIndexOf(' - ');
      const bookLink = [...document.querySelectorAll('.fic-header a[href], a[href^="/fiction/"]')]
        .find(link => link.pathname.replace(/\/$/, '') === royalRoadChapter.fictionPath &&
          link.origin === location.origin && cleanText(link.textContent));
      const bookTitle = cleanText(bookLink?.textContent ||
        (separator >= 0 ? docTitle.slice(separator + 3) : 'Royal Road'));
      const chapterHeading = document.querySelector('.fic-header h1') || document.querySelector('h1');
      const chapterTitle = cleanText(chapterHeading?.textContent ||
        (separator >= 0 ? docTitle.slice(0, separator) : docTitle)) || 'Chapter';
      return { bookTitle, chapterTitle };
    }

    const h1 = document.querySelector('h1');
    const h1Text = stripWordCount(h1?.textContent || '');
    const docTitle = stripWordCount(document.title.replace(/\s*-\s*Novel Phoenix\s*$/i, ''));

    let bookTitle = '';
    let chapterTitle = '';

    if (h1Text && /\bchapter\b/i.test(h1Text)) {
      const parts = h1Text.split(/\s+-\s+(?=Chapter\b)/i);
      if (parts.length >= 2) {
        bookTitle = parts[0].trim();
        chapterTitle = parts.slice(1).join(' - ').trim();
      } else {
        chapterTitle = h1Text;
      }
    }

    const bookLink =
      h1?.querySelector('a[href*="/novel/"]') ||
      document.querySelector('a[href*="/novel/"][href]:not([href*="/chapter-"])');

    if (!bookTitle) bookTitle = cleanText(bookLink?.textContent || '');

    if (!chapterTitle) {
      const match = docTitle.match(/(?:^|\s-\s)(Chapter\b.*)$/i);
      chapterTitle = match?.[1] || docTitle || 'Chapter';
    }

    if (!bookTitle) {
      const slug = location.pathname.match(/\/novel\/([^/]+)/)?.[1] || 'Novel';
      bookTitle = slug
        .split('-')
        .map(s => s ? s[0].toUpperCase() + s.slice(1) : '')
        .join(' ');
    }

    chapterTitle = stripWordCount(chapterTitle);
    bookTitle = stripWordCount(bookTitle);

    return { bookTitle, chapterTitle };
  }

  function novelBasePath(url = location.href) {
    try {
      const u = new URL(url, location.href);
      return u.pathname.match(/^(\/novel\/[^/]+)/i)?.[1] || null;
    } catch {
      return null;
    }
  }

  function currentChapterNumber(url = location.href) {
    try {
      const u = new URL(url, location.href);
      const pathMatch = u.pathname.match(/\/chapter(?:-|\/)(\d+(?:\.\d+)?)(?:[-/]|$)/i);
      if (pathMatch) return Number(pathMatch[1]);

      const queryValue =
        u.searchParams.get('chapter') ||
        u.searchParams.get('chapterId') ||
        u.searchParams.get('chapter_id');
      const queryMatch = String(queryValue || '').match(/(\d+(?:\.\d+)?)/);
      return queryMatch ? Number(queryMatch[1]) : null;
    } catch {
      return null;
    }
  }

  function looksLikeChapterPage() {
    if (isInk) return !!inkChapter;
    if (isRoyalRoad) return Boolean(royalRoadChapter);
    if (!/^\/novel\/[^/]+/i.test(location.pathname)) return false;
    if (/\/chapter(?:-|\/)/i.test(location.pathname)) return true;
    if (currentChapterNumber() !== null) return true;

    const headingText = cleanText(
      document.querySelector('h1,h2,[class*="chapter" i]')?.textContent || ''
    );
    const bodyText = cleanText(document.body?.innerText || '');
    return /\bchapter\s*\d+/i.test(headingText) && bodyText.length >= 800;
  }

  function sameNovelChapterUrl(href) {
    try {
      const u = new URL(href, location.href);
      const base = novelBasePath();
      if (!base || u.origin !== location.origin) return false;
      if (!u.pathname.startsWith(base)) return false;
      return /\/chapter(?:-|\/)/i.test(u.pathname) || currentChapterNumber(u.href) !== null;
    } catch {
      return false;
    }
  }

  function detectNavigation() {
    if (isInk) {
      const shell = document.querySelector('.reader-shell');
      const target = direction => {
        const href = shell.querySelector('.chapter-nav a[rel~="' + direction + '"], .chapter-nav a.' + direction)?.getAttribute('href') || shell.dataset[direction];
        if (!href) return null;
        try {
          const url = new URL(href, location.href);
          const base = inkChapter[1] + '/chapter/';
          const id = url.pathname.slice(base.length).replace(/\/$/, '');
          return url.origin === location.origin && url.pathname.startsWith(base) &&
            id && !id.includes('/') && id !== inkChapter[2] ? url.href : null;
        } catch { return null; }
      };
      prevUrl = target('prev');
      nextUrl = target('next');
      return;
    }
    if (isRoyalRoad) {
      detectRoyalRoadNavigation();
      return;
    }

    const currentNum = currentChapterNumber();
    const links = [...document.querySelectorAll('a[href]')];

    const explicitNext = links.find(a =>
      a.rel === 'next' ||
      /^(next|next chapter)$/i.test(cleanText(a.textContent)) ||
      /(next|right)/i.test(`${a.className} ${a.getAttribute('aria-label') || ''}`)
    );

    const explicitPrev = links.find(a =>
      a.rel === 'prev' ||
      /^(prev|previous|previous chapter)$/i.test(cleanText(a.textContent)) ||
      /(prev|previous|left)/i.test(`${a.className} ${a.getAttribute('aria-label') || ''}`)
    );

    if (explicitNext && sameNovelChapterUrl(explicitNext.href)) nextUrl = explicitNext.href;
    if (explicitPrev && sameNovelChapterUrl(explicitPrev.href)) prevUrl = explicitPrev.href;

    if (currentNum !== null) {
      const chapterLinks = links
        .filter(a => sameNovelChapterUrl(a.href))
        .map(a => ({ href: a.href, num: currentChapterNumber(a.href) }))
        .filter(x => x.num !== null && x.num !== currentNum);

      const lower = chapterLinks
        .filter(x => x.num < currentNum)
        .sort((a, b) => b.num - a.num)[0];

      const higher = chapterLinks
        .filter(x => x.num > currentNum)
        .sort((a, b) => a.num - b.num)[0];

      if (!prevUrl && lower) prevUrl = lower.href;
      if (!nextUrl && higher) nextUrl = higher.href;
    }

    const pathMatch = location.pathname.match(/^(.*\/chapter-)(\d+)([^/]*)\/?$/i);
    if (pathMatch) {
      const n = Number(pathMatch[2]);
      if (!prevUrl && n > 1) prevUrl = `${location.origin}${pathMatch[1]}${n - 1}`;
      if (!nextUrl) nextUrl = `${location.origin}${pathMatch[1]}${n + 1}`;
    }
  }

  function parseRoyalRoadChapter(pathname) {
    const match = pathname.match(/^(\/fiction\/(\d+)(?:\/[^/]+)?)\/chapter\/(\d+)(?:\/[^/]+)?\/?$/i);
    if (!match) return null;
    return { fictionPath:match[1], fictionId:match[2], chapterId:match[3] };
  }

  function detectRoyalRoadNavigation() {
    // Royal Road chapter IDs do not define the publication order.
    const candidates = document.querySelectorAll(
      'link[rel~="prev"][href], link[rel~="next"][href], a[href*="/chapter/"]'
    );
    for (const link of candidates) {
      if (link.closest('.chapter-content, #chapter-content, .author-note-portlet, #comments, .comment-list, footer')) continue;
      const url = new URL(link.getAttribute('href'), location.href);
      if (url.origin !== location.origin) continue;

      const target = parseRoyalRoadChapter(url.pathname);
      if (!target || target.fictionId !== royalRoadChapter.fictionId ||
          target.chapterId === royalRoadChapter.chapterId) continue;

      const labels = [link.textContent, link.getAttribute('aria-label'), link.title]
        .map(label => cleanText((label || '').replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '')));
      const rel = link.rel.split(/\s+/);
      if (!prevUrl && (rel.includes('prev') || labels.some(label => /^prev(?:ious)?(?: chapter)?$/i.test(label)))) {
        prevUrl = link.href;
      }
      if (!nextUrl && (rel.includes('next') || labels.some(label => /^next(?: chapter)?$/i.test(label)))) {
        nextUrl = link.href;
      }
      if (prevUrl && nextUrl) break;
    }
  }

  function chaptersUrl() {
    if (isInk) return location.origin + inkChapter[1] + '/chapters/';
    if (isRoyalRoad) return `${location.origin}${royalRoadChapter.fictionPath}`;
    const base = novelBasePath();
    return base ? `${location.origin}${base}/chapters` : location.origin;
  }

  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  function css() {
    return `
      #nper-root, #nper-root * { box-sizing: border-box; }

      #nper-root {
        --bg:#fff;
        --fg:#111;
        --muted:#666;
        --border:#8d8d8d;
        --panel:#fff;
        --font-size:${settings.fontSize}px;
        --line-height:${settings.lineHeight};
        --margin:${settings.margin}px;
        --weight:${settings.boldness};
        --reading-font:${readingFontFamily()};
        position:relative;
        width:100%;
        min-width:0;
        z-index:2147483647;
        background:var(--bg);
        color:var(--fg);
        font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
        touch-action:manipulation;

        /* Prevent Android/Firefox from automatically enlarging text when
           entering fullscreen or otherwise changing the viewport. */
        -webkit-text-size-adjust:none;
        text-size-adjust:none;
      }

      /* Isolate the original website without removing its DOM. Native vertical
         scrolling must reach the top-level document for Firefox's URL bar. */
      html.nper-document-flow,
      html.nper-document-flow body {
        display:block !important;
        position:static !important;
        width:100% !important;
        height:auto !important;
        min-height:0 !important;
        max-height:none !important;
        margin:0 !important;
        padding:0 !important;
        overflow-x:clip !important;
        overflow-y:visible !important;
        scroll-behavior:auto !important;
        scroll-snap-type:none !important;
        overflow-anchor:none !important;
        transform:none !important;
        visibility:visible !important;
      }
      html.nper-document-flow body > :not(#nper-root) {
        display:none !important;
      }

      #nper-header {
        position:relative;
        width:100%;
        background:var(--panel);
      }

      /* Keep the scroll range intact even when Firefox stops with part
         of the toolbar still inside the visible viewport. */
      #nper-root.nper-reading #nper-header {
        visibility:hidden !important;
        pointer-events:none !important;
        opacity:0 !important;
      }

      #nper-surface {
        position:relative;
        width:100%;
        height:100vh;
        /* Allocate the full reading page before Firefox retracts its bars. */
        height:100lvh;
        overflow:hidden;
        overflow:clip;
        background:var(--bg);
      }

      #nper-root:fullscreen {
        position:fixed !important;
        inset:0 !important;
        width:100% !important;
        height:100% !important;
        overflow:hidden !important;
      }
      #nper-root.nper-native-fullscreen {
        position:fixed !important;
        inset:0 !important;
        width:100% !important;
        height:100% !important;
        overflow:hidden !important;
      }
      #nper-root:fullscreen #nper-header,
      #nper-root.nper-native-fullscreen #nper-header { display:none !important; }
      #nper-root:fullscreen #nper-surface,
      #nper-root.nper-native-fullscreen #nper-surface { height:100% !important; }

      /* Protect the reader in both modes while leaving form controls native. */
      #nper-root, #nper-root *:not(input):not(select):not(option) {
        -webkit-user-select:none !important;
        -moz-user-select:none !important;
        user-select:none !important;
        -webkit-touch-callout:none !important;
      }

      #nper-root[data-theme="paper"] {
        --bg:#f1efe7;
        --fg:#151515;
        --muted:#555;
        --border:#777;
        --panel:#f1efe7;
      }

      #nper-root[data-theme="dark"] {
        --bg:#111;
        --fg:#eee;
        --muted:#bbb;
        --border:#777;
        --panel:#111;
      }

      #nper-stage {
        position:absolute;
        left:50%;
        top:50%;
        width:var(--stage-width,100%);
        height:var(--stage-height,100%);
        background:var(--bg);
        color:var(--fg);
        transform-origin:center center;
        transform:translate(-50%,-50%) rotate(var(--reader-rotation,0deg));
      }

      /* Transparent guards stay at all four physical edges when rotated. */
      .nper-touch-free-zone {
        position:absolute;
        z-index:4;
        /* Protected strips ignore taps but can pass vertical scrolling. */
        touch-action:pan-y;
      }
      #nper-touch-free-top,
      #nper-touch-free-bottom {
        left:0;
        right:0;
        height:0.8cm;
      }
      #nper-touch-free-left,
      #nper-touch-free-right {
        top:0;
        bottom:0;
        width:0.8cm;
      }
      #nper-touch-free-top { top:0; }
      #nper-touch-free-bottom { bottom:0; }
      #nper-touch-free-left { left:0; }
      #nper-touch-free-right { right:0; }

      /* Horizontal swipes are handled once at the reader root, including
         the transparent edge buttons. Keep native vertical scrolling. */
      #nper-reader,
      #nper-left,
      #nper-right,
      #nper-toolbar {
        touch-action:pan-y;
      }

      /* Physical vertical scrolling remains native in normal page mode.
         Horizontal movement is still processed by the original swipe logic.
         Rotated reading keeps manual gestures to avoid changing their axes. */
      #nper-root.nper-quarter-turn #nper-reader,
      #nper-root.nper-quarter-turn #nper-left,
      #nper-root.nper-quarter-turn #nper-right {
        touch-action:none;
      }

      /* One physical 44px row, including chapter navigation and page count.
         No second menu strip or forced scroll animation. The title alone
         shrinks on narrow screens, rather than wrapping controls onto a row. */
      #nper-toolbar {
        --toolbar-button:clamp(25px,8.5vw,42px);
        position:relative;
        z-index:6;
        width:100%;
        height:44px;
        display:grid;
        grid-template-columns:repeat(2,var(--toolbar-button)) minmax(0,1fr) repeat(6,var(--toolbar-button));
        align-items:center;
        gap:4px;
        padding:3px 4px;
        overflow:hidden;
        background:var(--panel);
        border-bottom:1px solid var(--border);
      }

      .nper-icon-btn,
      #nper-panel button,
      #nper-panel select {
        min-height:44px;
        min-width:44px;
        border:1.5px solid var(--fg);
        border-radius:7px;
        background:var(--panel);
        color:var(--fg);
        font:700 16px/1 system-ui,-apple-system,sans-serif;
      }

      .nper-icon-btn {
        position:relative;
        padding:0;
      }

      #nper-root #nper-toolbar .nper-icon-btn {
        display:grid;
        place-items:center;
        width:100%;
        height:36px;
        min-width:0;
        min-height:0;
        padding:0;
        font-size:clamp(12px,3.8vw,16px);
        border-radius:5px;
        line-height:1;
      }

      /* Hamburger icon: three CSS lines. No Unicode character required. */
      #nper-chapters::before,
      #nper-chapters::after,
      #nper-chapters .nper-hamburger-mid {
        content:"";
        position:absolute;
        left:50%;
        width:16px;
        height:2px;
        transform:translateX(-50%);
        background:var(--fg);
        border-radius:2px;
      }

      #nper-chapters::before { top:calc(50% - 6px); }
      #nper-chapters .nper-hamburger-mid { top:calc(50% - 1px); }
      #nper-chapters::after { top:calc(50% + 4px); }

      /* Exit icon: CSS X. */
      #nper-exit::before,
      #nper-exit::after {
        content:"";
        position:absolute;
        width:18px;
        height:2px;
        left:50%;
        top:50%;
        background:var(--fg);
        border-radius:2px;
      }

      #nper-exit::before { transform:translate(-50%,-50%) rotate(45deg); }
      #nper-exit::after { transform:translate(-50%,-50%) rotate(-45deg); }

      /* Previous/next chapter arrows are drawn with CSS borders. */
      .nper-arrow {
        position:relative;
        width:18px;
        height:18px;
        display:block;
        margin:auto;
      }

      .nper-arrow::before {
        content:"";
        position:absolute;
        width:10px;
        height:10px;
        top:3px;
        border-top:2px solid var(--fg);
        border-right:2px solid var(--fg);
      }

      .nper-arrow-left::before {
        left:5px;
        transform:rotate(-135deg);
      }

      .nper-arrow-right::before {
        right:5px;
        transform:rotate(45deg);
      }

      #nper-book {
        min-width:0;
        display:flex;
        flex-direction:column;
        overflow:hidden;
        white-space:nowrap;
        font-size:12px;
        font-weight:700;
        line-height:1.15;
      }

      #nper-book-title,
      #nper-chapter-small {
        min-width:0;
        display:block;
        overflow:hidden;
        text-overflow:ellipsis;
      }

      .nper-book-meta {
        display:flex;
        align-items:center;
        min-width:0;
        gap:3px;
        color:var(--muted);
        font-size:10px;
        font-weight:500;
      }

      #nper-chapter-small { flex:1 1 0; }

      #nper-status {
        flex:0 0 auto;
        white-space:nowrap;
        font-variant-numeric:tabular-nums;
      }

      #nper-reader {
        position:absolute;
        left:0;
        right:0;
        top:0;
        bottom:0;
        overflow:auto;
        background:var(--bg);
        color:var(--fg);
        scroll-behavior:auto !important;
        overscroll-behavior-x:none;
        overscroll-behavior-y:auto;
      }

      #nper-article {
        -webkit-text-size-adjust:none;
        text-size-adjust:none;
        max-width:900px;
        min-height:100%;
        margin:0 auto;
        padding:calc(var(--margin) * .8) var(--margin) calc(var(--margin) * 1.2);
        font-size:var(--font-size);
        line-height:var(--line-height);
        font-weight:var(--weight);
        font-family:var(--reading-font);
      }

      #nper-title {
        margin:.35em 0 1.5em;
        text-align:center;
        font:700 1.22em/1.3 var(--reading-font);
      }

      .nper-p {
        font:inherit;
        font-style:normal;
        margin:0;
        padding:0 0 1em;
        text-indent:0 !important;
        orphans:3;
        widows:3;
        overflow-wrap:anywhere;
      }
      .nper-p + .nper-p {
        text-indent:0;
      }
      .nper-heading {
        margin:1.5em 0 .9em;
        font-weight:700;
        text-align:center;
        break-after:avoid;
        break-after:avoid-column;
      }

      #nper-root[data-mode="paged"] #nper-reader {
        overflow-x:auto;
        overflow-y:hidden;
        scroll-snap-type:x mandatory;
        scroll-behavior:auto !important;
        overscroll-behavior-x:none;
        scrollbar-width:none;
      }

      #nper-root[data-mode="paged"] #nper-reader::-webkit-scrollbar {
        display:none;
      }

      #nper-track {
        min-height:100%;
        width:100%;
      }

      #nper-root[data-mode="paged"] #nper-track {
        display:flex;
        align-items:stretch;
        height:100%;
        min-height:100%;
      }

      /* Reverse the preview's page order while keeping the text readable.
         The actual page order and saved reading positions stay unchanged. */
      #nper-root.nper-reverse-swipe .nper-page {
        transform:scaleX(-1);
      }

      .nper-page {
        flex:none;
        height:100%;
        padding:calc(var(--margin) * .7) var(--margin);
        background:var(--bg);
        scroll-snap-align:start;
        scroll-snap-stop:always;
        overflow:hidden;
      }

      .nper-page-inner {
        -webkit-text-size-adjust:none;
        text-size-adjust:none;
        display:flow-root;
        width:100%;
        height:100%;
        overflow:hidden;
        font-size:var(--font-size);
        line-height:var(--line-height);
        font-weight:var(--weight);
        font-family:var(--reading-font);
      }

      #nper-root .nper-source-run { font:inherit; }
      #nper-root .nper-source-italic { font-style:italic; }
      #nper-root .nper-source-bold { font-weight:700; }
      #nper-root[data-original-italics="off"] .nper-source-italic { font-style:normal; }
      #nper-root[data-original-bold="off"] .nper-source-bold { font-weight:inherit; }

      .nper-split-fragment { padding-bottom:0; }

      #nper-left,
      #nper-right {
        position:absolute;
        z-index:3;
        top:0;
        bottom:0;
        width:27%;
        background:transparent;
        border:0;
        padding:0;
      }

      #nper-left { left:0; }
      #nper-right { right:0; }

      /* Android WebView can paint its default touch highlight over the
         entire invisible button. Suppress that and any site button states. */
      #nper-root #nper-left,
      #nper-root #nper-right,
      #nper-root #nper-left:hover,
      #nper-root #nper-right:hover,
      #nper-root #nper-left:active,
      #nper-root #nper-right:active,
      #nper-root #nper-left:focus,
      #nper-root #nper-right:focus,
      #nper-root .nper-touch-free-zone {
        -webkit-tap-highlight-color:rgba(0,0,0,0) !important;
        -webkit-appearance:none !important;
        appearance:none !important;
        background:transparent !important;
        box-shadow:none !important;
        outline:none !important;
        border:0 !important;
        filter:none !important;
      }

      /* Keep a visible keyboard-focus indicator, but never a shaded zone. */
      #nper-root #nper-left:focus-visible,
      #nper-root #nper-right:focus-visible {
        outline:1px dashed var(--fg) !important;
        outline-offset:-2px;
      }

      #nper-panel {
        display:none;
        position:absolute;
        z-index:10;
        right:8px;
        top:8px;
        box-sizing:border-box;
        width:min(370px,calc(50% - 8px));
        overflow-wrap:anywhere;
        height:var(--aa-height,auto);
        transform-origin:top right;
        align-items:stretch;
        gap:8px;
        overscroll-behavior:contain;
        touch-action:pan-y;
        overflow:hidden;
        padding:clamp(5px,1vw,10px);
        background:var(--panel);
        color:var(--fg);
        border:2px solid var(--fg);
        border-radius:8px;
        font:14px/1.2 system-ui,sans-serif;
        --control:clamp(30px,calc((var(--panel-room,600px) - 194px) / 9),42px);
      }
      #nper-panel.open { display:flex; flex-direction:column; }
      #nper-panel.open.aa-split { flex-direction:row; }
      #nper-panel .aa-group {
        display:flex; flex-direction:column; justify-content:space-between;
        flex:1 0 auto; min-width:0;
      }
      #nper-panel.aa-split .aa-group { flex:1 1 0; }
      #nper-panel .aa-group > * { flex-shrink:0; }
      #nper-panel .aa-group > div { min-width:0; }
      #nper-panel .aa-group button { white-space:normal; line-height:1.1; }
      #nper-panel .nper-grid2 > * { min-width:0; }
      #nper-panel #nper-profile { display:block; margin-bottom:6px; }
      #nper-panel.aa-stack .nper-type,
      #nper-panel.aa-stack .nper-grid2 { grid-template-columns:minmax(0,1fr); gap:3px; }
      #nper-root.nper-narrow #nper-panel .nper-stepper { grid-template-columns:32px minmax(0,1fr) 32px; gap:3px; }
      #nper-panel :is(button,select) {
        min-width:0; min-height:0; height:var(--control);
        padding:0 4px; font-size:14px; margin:0;
      }
      #nper-panel label, #nper-panel output {
        display:block; font:inherit; margin:0; padding:0; color:inherit;
      }
      #nper-panel label { font-weight:600; }
      #nper-panel .nper-row {
        display:flex; justify-content:space-between; margin:0 0 2px;
      }
      #nper-panel .nper-stepper {
        display:grid; grid-template-columns:42px minmax(0,1fr) 42px;
        gap:8px; align-items:center; margin-bottom:6px;
      }
      #nper-panel .nper-stepper button { font-size:21px; }
      #nper-panel input[type="range"] {
        width:100%; min-width:0; height:28px; margin:0; accent-color:var(--fg);
      }
      #nper-panel .nper-grid2 {
        display:grid; grid-template-columns:repeat(2,minmax(0,1fr));
        gap:6px; margin-top:6px;
      }
      #nper-panel select { width:100%; }
      #nper-panel .nper-type {
        display:grid; grid-template-columns:auto minmax(0,1fr); gap:8px; align-items:center;
      }
      #nper-panel .nper-options label { margin-bottom:2px; }
      #nper-panel #nper-page-tap-mode { font-size:13px; }
      #nper-panel #nper-hide-ui { font-size:13px; }

      #nper-notice {
        position:absolute;
        left:50%;
        top:70px;
        transform:translateX(-50%);
        z-index:20;
        max-width:90%;
        padding:10px 14px;
        border:2px solid var(--fg);
        background:var(--panel);
        color:var(--fg);
        font-weight:700;
        text-align:center;
      }

      #nper-root.nper-narrow #nper-left,
      #nper-root.nper-narrow #nper-right { width:30%; }

      @media (max-width: 430px) {
        #nper-toolbar { gap:3px; padding-inline:3px; }
        #nper-book { font-size:11px; }
        .nper-book-meta { font-size:9px; gap:2px; }
      }

      @media (max-width: 300px) {
        #nper-toolbar {
          --toolbar-button:min(25px,9vw);
          gap:2px;
          padding-inline:2px;
        }
      }

      @media (prefers-reduced-motion: reduce) {
        #nper-root,
        #nper-root * {
          animation:none !important;
          transition:none !important;
          scroll-behavior:auto !important;
        }
      }
    `;
  }

  function buildUI(info) {
    const style = document.createElement('style');
    style.id = 'nper-style';
    style.textContent = css();
    document.documentElement.appendChild(style);

    const root = document.createElement('div');
    root.id = 'nper-root';
    root.dataset.theme = settings.theme;
    root.dataset.font = settings.font;
    root.dataset.originalItalics = settings.showOriginalItalics ? 'on' : 'off';
    root.dataset.originalBold = settings.showOriginalBold ? 'on' : 'off';
    root.dataset.mode = settings.mode;
    root.dataset.chapterTitle = info.chapterTitle;
    root.innerHTML = `
      <div id="nper-header">
      <div id="nper-toolbar">
        <button id="nper-chapters" class="nper-icon-btn" title="All chapters" aria-label="All chapters">
          <span class="nper-hamburger-mid"></span>
        </button>

        <button id="nper-prev" class="nper-icon-btn" title="Previous chapter" aria-label="Previous chapter">
          <span class="nper-arrow nper-arrow-left" aria-hidden="true"></span>
        </button>

        <div id="nper-book">
          <span id="nper-book-title">${escapeHtml(info.bookTitle)}</span>
          <div class="nper-book-meta">
            <span id="nper-chapter-small">${escapeHtml(info.chapterTitle)}</span>
            <span id="nper-status" aria-label="Page 1">1</span>
          </div>
        </div>

        <button id="nper-next" class="nper-icon-btn" title="Next chapter" aria-label="Next chapter">
          <span class="nper-arrow nper-arrow-right" aria-hidden="true"></span>
        </button>

        <button id="nper-flip" class="nper-icon-btn" title="Rotate reader 90 degrees clockwise" aria-label="Rotate reader 90 degrees clockwise">V</button>
        <button id="nper-page-direction" class="nper-icon-btn" type="button" title="Next page on the right; tap to reverse" aria-label="Next page on the right; tap to reverse" aria-pressed="false">→</button>
        <button id="nper-fullscreen-shortcut" class="nper-icon-btn" title="Enter fullscreen" aria-label="Enter fullscreen">F</button>
        <button id="nper-aa" class="nper-icon-btn" title="Reading settings" aria-label="Reading settings">Aa</button>
        <button id="nper-exit" class="nper-icon-btn" title="Exit reader mode" aria-label="Exit reader mode"></button>
      </div>

      </div>
      <div id="nper-surface">
      <div id="nper-stage">
      <div id="nper-reader">
        <div id="nper-track"></div>
      </div>
      <button id="nper-left" aria-label="Previous page"></button>
      <button id="nper-right" aria-label="Next page"></button>
      <div id="nper-panel">
        <div class="aa-group">
        <select id="nper-profile" aria-label="Settings profile">
          <option value="normal">Aa · Normal</option>
          <option value="full">Aa · Fullscreen</option>
        </select>
        <div class="aa-setting"><div class="nper-row">
          <label>Font size</label>
          <output id="nper-font-out"></output>
        </div>
        <div class="nper-stepper">
          <button id="nper-font-minus" type="button" aria-label="Decrease font size">−</button>
          <input id="nper-font-size" type="range" min="17" max="36" step="1">
          <button id="nper-font-plus" type="button" aria-label="Increase font size">+</button>
        </div></div>

        <div class="aa-setting"><div class="nper-row">
          <label>Line spacing</label>
          <output id="nper-line-out"></output>
        </div>
        <div class="nper-stepper">
          <button id="nper-line-minus" type="button" aria-label="Decrease line spacing">−</button>
          <input id="nper-line-height" type="range" min="1.25" max="2.05" step="0.05">
          <button id="nper-line-plus" type="button" aria-label="Increase line spacing">+</button>
        </div></div>

        <div class="aa-setting"><div class="nper-row">
          <label>Margins</label>
          <output id="nper-margin-out"></output>
        </div>
        <div class="nper-stepper">
          <button id="nper-margin-minus" type="button" aria-label="Decrease margins">−</button>
          <input id="nper-margin" type="range" min="14" max="72" step="2">
          <button id="nper-margin-plus" type="button" aria-label="Increase margins">+</button>
        </div></div>

        <div class="aa-setting"><div class="nper-row">
          <label>Font weight</label>
          <output id="nper-weight-out"></output>
        </div>
        <div class="nper-stepper">
          <button id="nper-weight-minus" type="button" aria-label="Decrease font weight">−</button>
          <input id="nper-weight" type="range" min="400" max="600" step="100">
          <button id="nper-weight-plus" type="button" aria-label="Increase font weight">+</button>
        </div></div>

        </div>
        <div class="aa-group">
        <div class="nper-type">
          <label for="nper-font">Typeface</label>
        <select id="nper-font">
          <option value="sans">Arial / Helvetica (sans serif)</option>
          <option value="system">System</option>
          <option value="verdana">Verdana (sans serif)</option>
          <option value="trebuchet">Trebuchet MS (sans serif)</option>
          <option value="georgia">Georgia (serif)</option>
          <option value="mono">Courier (monospace)</option>
        </select>
        </div>
        <div class="nper-grid2">
          <button id="nper-show-italics" type="button" aria-pressed="true">Italics: On</button>
          <button id="nper-show-bold" type="button" aria-pressed="true">Bold: On</button>
        </div>

        <div class="nper-grid2 nper-options">
          <div><label for="nper-mode">Reading mode</label>
            <select id="nper-mode"><option value="paged">Pages</option><option value="scroll">Scrolling</option></select>
          </div>
          <div><label for="nper-theme">Theme</label>
            <select id="nper-theme"><option value="white">White</option><option value="paper">Paper</option><option value="dark">Dark</option></select>
          </div>
        </div>
        <div class="nper-grid2">
          <button id="nper-page-tap-mode" type="button">Page taps: Double</button>
          <button id="nper-hide-ui" type="button">Hide controls</button>
        </div>
        </div>
      </div>
      <div id="nper-touch-free-top" class="nper-touch-free-zone" aria-hidden="true"></div>
      <div id="nper-touch-free-bottom" class="nper-touch-free-zone" aria-hidden="true"></div>
      <div id="nper-touch-free-left" class="nper-touch-free-zone" aria-hidden="true"></div>
      <div id="nper-touch-free-right" class="nper-touch-free-zone" aria-hidden="true"></div>
      </div>
      </div>
    `;

    root.querySelector('#nper-book').title = info.bookTitle + ' — ' + info.chapterTitle;
    originalDocumentScroll = window.scrollY;
    document.body.appendChild(root);
    document.documentElement.classList.add('nper-document-flow');
    window.scrollTo(0, 0);

    updateReaderOrientation();
    syncControls();
    bindUI();
    updateFlipButton();
    updateFullscreenButton();
    scheduleLayout(true);
  }

  function blockElement(block, blockIndex, text = block.text, start = 0) {
    let el;
    if (block.kind === 'title') {
      el = document.createElement('h1');
      el.id = blockIndex === 0 ? 'nper-title' : '';
      el.className = 'nper-title';
    } else if (block.kind === 'heading') {
      el = document.createElement('div');
      el.className = 'nper-heading';
    } else {
      el = document.createElement('p');
      el.className = 'nper-p';
    }

    renderBlockText(el, block, text, start);
    el.dataset.blockIndex = String(blockIndex);
    el.dataset.start = String(start);
    el.dataset.end = String(start + text.length);
    return el;
  }

  function createPage(width) {
    const page = document.createElement('section');
    page.className = 'nper-page';
    page.style.width = `${width}px`;
    page.style.flexBasis = `${width}px`;

    const inner = document.createElement('div');
    inner.className = 'nper-page-inner';
    page.appendChild(inner);
    return { page, inner };
  }

  function fits(inner) {
    return inner.scrollHeight <= inner.clientHeight + 1;
  }

  function relativeY(box,reader,end=false) {
    const r = reader.getBoundingClientRect();
    switch ((readerRotation + 360) % 360) {
      case 90: return r.right - (end ? box.left : box.right);
      case 180: return r.bottom - (end ? box.top : box.bottom);
      case 270: return (end ? box.right : box.left) - r.left;
      default: return (end ? box.bottom : box.top) - r.top;
    }
  }

  function characterBox(el,index) {
    const walker = document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (index < node.length) {
        const r = document.createRange();
        r.setStart(node,index);
        r.setEnd(node,index+1);
        return r.getBoundingClientRect();
      }
      index -= node.length;
    }
    return el.getBoundingClientRect();
  }

  function restoreScrollAnchor(anchor) {
    const reader = document.getElementById('nper-reader');
    const el = document.getElementById('nper-article')?.children[anchor.blockIndex];
    if (!el) return;
    if (!anchor.blockIndex && !anchor.start) { reader.scrollTop = 0; return; }
    const box = characterBox(el,anchor.start);
    reader.scrollTop += relativeY(box,reader) - 2;
  }

  function capturePageAnchor() {
    const reader = document.getElementById('nper-reader');
    if (!reader) return null;
    const article = reader.querySelector('#nper-article');
    if (article) {
      const first = Array.from(article.children).find(el => relativeY(el.getBoundingClientRect(),reader,true) > 2);
      if (!first) return null;
      let lo = 0, hi = first.textContent.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (relativeY(characterBox(first,mid),reader,true) > 2) hi = mid;
        else lo = mid + 1;
      }
      return {blockIndex:Number(first.dataset.blockIndex),start:lo < first.textContent.length ? lo : 0};
    }

    const pages = [...document.querySelectorAll('.nper-page')];
    const index = Math.max(
      0,
      Math.min(pages.length - 1, Math.round(reader.scrollLeft / pageWidth()))
    );
    const block = pages[index]?.querySelector('[data-block-index]');
    if (!block) return null;

    return {
      blockIndex:Number(block.dataset.blockIndex),
      start:Number(block.dataset.start || 0)
    };
  }

  function restorePageAnchor(anchor) {
    const reader = document.getElementById('nper-reader');
    if (!reader) return;
    if (!anchor) {
      reader.scrollLeft = 0;
      return;
    }

    const pages = [...document.querySelectorAll('.nper-page')];
    let pageIndex = 0;

    outer:
    for (let i = 0; i < pages.length; i += 1) {
      const fragments = pages[i].querySelectorAll(
        `[data-block-index="${anchor.blockIndex}"]`
      );
      for (const fragment of fragments) {
        const start = Number(fragment.dataset.start || 0);
        const end = Number(fragment.dataset.end || 0);
        if (anchor.start >= start && anchor.start < end) {
          pageIndex = i;
          break outer;
        }
      }
    }

    reader.scrollTop = 0;
    reader.scrollLeft = pageIndex * pageWidth();
  }

  function longestFittingPrefix(inner, block, blockIndex, text, sourceStart) {
    const words = text.match(/\S+\s*/g) || [text];
    let low = 1;
    let high = words.length;
    let bestText = '';
    const candidate = blockElement(block, blockIndex, '', sourceStart);
    candidate.classList.add('nper-split-fragment');
    inner.appendChild(candidate);

    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const value = words.slice(0, mid).join('').trimEnd();
      renderBlockText(candidate, block, value, sourceStart);
      if (fits(inner)) {
        bestText = value;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    // Also handle pathological unbroken strings without risking an endless loop.
    if (!bestText) {
      const chars = Array.from(text);
      low = 1;
      high = chars.length;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const value = chars.slice(0, mid).join('');
        renderBlockText(candidate, block, value, sourceStart);
        if (fits(inner)) {
          bestText = value;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
    }

    candidate.remove();
    return bestText;
  }

  // Keep only the previous layout, detached from the document. The current
  // chapter is immutable during this reader session. No text is persisted.
  let currentPageKey = null;
  let previousPages = null;

  function reusePageLayout(track, key, anchor) {
    const matches = pages => !anchor || Array.from(pages).some(page => {
      const first = page.querySelector('[data-block-index]');
      return first && Number(first.dataset.blockIndex) === anchor.blockIndex &&
        Number(first.dataset.start) === anchor.start;
    });
    if (currentPageKey === key && track.childElementCount && matches(track.children)) {
      restorePageAnchor(anchor);
      return true;
    }
    const hit = previousPages?.key === key && matches(previousPages.nodes) ? previousPages : null;
    previousPages = currentPageKey && track.childElementCount ?
      { key:currentPageKey, nodes:Array.from(track.children), width:track.style.width } : null;
    currentPageKey = key;
    if (!hit) return false;
    track.style.width = hit.width;
    track.replaceChildren(...hit.nodes);
    restorePageAnchor(anchor);
    return true;
  }

  function paginateContent(anchor = capturePageAnchor()) {
    const root = document.getElementById('nper-root');
    const reader = document.getElementById('nper-reader');
    const track = document.getElementById('nper-track');
    if (!root || !reader || !track) return;

    /*
     * Pagination invariant:
     *   page border-box width === reader.clientWidth
     *   page content width    === page width - (2 * margin)
     *   track width           === page count * page width
     *
     * Every page is therefore both a real layout box and a real snap target.
     * Page count and the final scroll position never depend on fragmented
     * multi-column overflow geometry, which differs between Gecko and WebKit.
     */
    const width = pageWidth();
    const key = JSON.stringify([width, reader.clientHeight, settings.fontSize,
      settings.lineHeight, settings.margin, settings.boldness, settings.font,
      settings.showOriginalBold, settings.showOriginalItalics]);
    if (reusePageLayout(track, key, anchor)) return;
    const blocks = [
      { kind:'title', text:root.dataset.chapterTitle || 'Chapter' },
      ...contentBlocks
    ];
    const pages = [];

    track.replaceChildren();
    track.style.width = `${width}px`;

    let current = createPage(width);
    track.appendChild(current.page);
    pages.push(current.page);

    const startPage = () => {
      current = createPage(width);
      track.appendChild(current.page);
      pages.push(current.page);
    };

    for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
      const block = blocks[blockIndex];
      // Force one page boundary at the exact source character. Keep the
      // preceding text accessible by turning back, even inside long paragraphs.
      const pinned = blockIndex === anchor?.blockIndex;
      const cut = pinned && anchor.start > 0 && anchor.start < block.text.length ? anchor.start : 0;
      for (const offset of cut ? [0,cut] : [0]) {
        if (pinned && offset === cut && current.inner.childElementCount) startPage();
        const limit = cut && offset === 0 ? cut : block.text.length;
        let remaining = block.text.slice(offset,limit).trimEnd();
        const sourceEnd = offset + remaining.length;
        let sourceStart = offset;

        while (remaining) {
          const whole = blockElement(block, blockIndex, remaining, sourceStart);
          current.inner.appendChild(whole);
          if (fits(current.inner)) break;
          whole.remove();

          // Move a whole paragraph to the next page whenever that can avoid a split.
          if (current.inner.childElementCount > 0) {
            startPage();
            continue;
          }

          // Split only a block that is taller than an otherwise empty page.
          const prefix = longestFittingPrefix(
            current.inner,
            block,
            blockIndex,
            remaining,
            sourceStart
          );
          const fragmentText = prefix || Array.from(remaining)[0] || '';
          const fragment = blockElement(block, blockIndex, fragmentText, sourceStart);
          fragment.classList.add('nper-split-fragment');
          current.inner.appendChild(fragment);

          remaining = remaining.slice(fragmentText.length).trimStart();
          sourceStart = sourceEnd - remaining.length;
          if (remaining) startPage();
        }
      }
    }

    track.style.width = `${pages.length * width}px`;
    pages.forEach((page, index) => {
      page.setAttribute('aria-label', `Page ${index + 1} of ${pages.length}`);
    });
    restorePageAnchor(anchor);
  }

  function renderScrollingContent() {
    currentPageKey = previousPages = null;
    const root = document.getElementById('nper-root');
    const track = document.getElementById('nper-track');
    if (!root || !track) return;

    const article = document.createElement('article');
    article.id = 'nper-article';
    article.appendChild(blockElement(
      { kind:'title', text:root.dataset.chapterTitle || 'Chapter' },
      0
    ));
    contentBlocks.forEach((block, index) => {
      article.appendChild(blockElement(block, index + 1));
    });

    track.replaceChildren(article);
    track.style.width = '100%';
  }

  function layoutContent(resetPage = false) {
    const reader = document.getElementById('nper-reader');
    if (!reader) return;
    if (resetPage) {
      reader.scrollLeft = 0;
      reader.scrollTop = 0;
    }

    const orientationAnchor = pendingOrientationAnchor;
    pendingOrientationAnchor = null;
    if (settings.mode === 'paged') paginateContent(orientationAnchor || undefined);
    else {
      renderScrollingContent();
      if (orientationAnchor) restoreScrollAnchor(orientationAnchor);
    }

    const usedPendingLanding = applyPendingChapterLanding();

    // On the first completed layout only, restore the last reading position
    // unless chapter navigation explicitly requested the first/last page.
    if (!readingPositionReady) {
      if (!usedPendingLanding) applySavedReadingPosition();
      readingPositionReady = true;
    }

    updateStatus();
  }

  function scheduleLayout(resetPage = false) {
    cancelAnimationFrame(layoutFrame);
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      layoutContent(resetPage);
    });
  }

  function applySettings(resetPage = false) {
    const root = document.getElementById('nper-root');
    if (!root) return;

    if (readingPositionReady && !pendingOrientationAnchor) pendingOrientationAnchor = capturePageAnchor();
    root.dataset.theme = settings.theme;
    root.dataset.font = settings.font;
    root.dataset.originalItalics = settings.showOriginalItalics ? 'on' : 'off';
    root.dataset.originalBold = settings.showOriginalBold ? 'on' : 'off';
    root.dataset.mode = settings.mode;

    root.style.setProperty('--font-size', `${settings.fontSize}px`);
    root.style.setProperty('--line-height', settings.lineHeight);
    root.style.setProperty('--margin', `${settings.margin}px`);
    root.style.setProperty('--weight', settings.boldness);
    root.style.setProperty('--reading-font', readingFontFamily());

    saveSettings();
    syncControls();

    scheduleLayout(resetPage);
  }

  // The toolbar can edit either profile without switching the reading view.
  function aaProfile() {
    return document.getElementById('nper-profile')?.value === 'full'
      ? (fullProfile ||= {...normalProfile}) : normalProfile;
  }

  function commitAa() {
    if (aaProfile() === settings) return applySettings(false);
    saveSettings();
    syncControls();
  }

  function syncControls() {
    const set = (id, value) => {
      const el = document.getElementById(id);
      if (el) el.value = value;
    };

    const profile = aaProfile();
    set('nper-font-size', profile.fontSize);
    set('nper-line-height', profile.lineHeight);
    set('nper-margin', profile.margin);
    set('nper-weight', profile.boldness);
    set('nper-font', profile.font);
    set('nper-mode', profile.mode);
    set('nper-theme', profile.theme);

    const formatButton = (id, name, enabled) => {
      const button = document.getElementById(id);
      if (!button) return;
      button.textContent = `${name}: ${enabled ? 'On' : 'Off'}`;
      button.setAttribute('aria-pressed', String(enabled));
      button.setAttribute('aria-label', `${enabled ? 'Hide' : 'Show'} original ${name.toLowerCase()}`);
    };
    formatButton('nper-show-italics', 'Italics', profile.showOriginalItalics);
    formatButton('nper-show-bold', 'Bold', profile.showOriginalBold);

    const out = (id, value) => {
      const el = document.getElementById(id);
      if (el) el.textContent = value;
    };

    out('nper-font-out', `${profile.fontSize}px`);
    out('nper-line-out', Number(profile.lineHeight).toFixed(2));
    out('nper-margin-out', `${profile.margin}px`);
    out('nper-weight-out', String(profile.boldness));

    const tapButton = document.getElementById('nper-page-tap-mode');
    if (tapButton) {
      const single = profile.pageTapMode === 'single';
      tapButton.textContent = single ? 'Page taps: Single' : 'Page taps: Double';
      tapButton.title = single
        ? 'Use one tap on the page edge to change page'
        : 'Use two taps on the page edge to change page';
      tapButton.setAttribute(
        'aria-label',
        single ? 'Page turning uses single tap' : 'Page turning uses double tap'
      );
    }

    fitAaPanel();
    const directionButton = document.getElementById('nper-page-direction');
    const nextOnLeft = settings.pageTurnDirection === 'left';
    if (directionButton) {
      const label = nextOnLeft
        ? 'Next page on the left; tap to reverse'
        : 'Next page on the right; tap to reverse';
      directionButton.textContent = nextOnLeft ? '←' : '→';
      directionButton.title = label;
      directionButton.setAttribute('aria-label', label);
      directionButton.setAttribute('aria-pressed', String(nextOnLeft));
    }
    document.getElementById('nper-left')?.setAttribute(
      'aria-label', nextOnLeft ? 'Next page' : 'Previous page'
    );
    document.getElementById('nper-right')?.setAttribute(
      'aria-label', nextOnLeft ? 'Previous page' : 'Next page'
    );
  }

  function pageDirectionSign() {
    return settings.pageTurnDirection === 'left' ? -1 : 1;
  }

  function pageWidth() {
    const reader = document.getElementById('nper-reader');
    if (!reader) return Math.max(1, window.innerWidth || 1);
    return Math.max(1, reader.clientWidth);
  }

  function snapToNearestPage() {
    if (settings.mode !== 'paged') return;

    const reader = document.getElementById('nper-reader');
    if (!reader) return;

    const width = pageWidth();
    const pages = Math.max(1, document.querySelectorAll('.nper-page').length);
    const targetPage = Math.max(
      0,
      Math.min(pages - 1, Math.round(reader.scrollLeft / width))
    );
    const target = targetPage * width;

    if (Math.abs(reader.scrollLeft - target) > 1) {
      reader.scrollLeft = target;
    }

    requestAnimationFrame(updateStatus);
  }

  function updateStatus() {
    const reader = document.getElementById('nper-reader');
    const status = document.getElementById('nper-status');
    if (!reader || !status) return;

    if (settings.mode === 'paged') {
      const width = pageWidth();
      const pages = Math.max(1, document.querySelectorAll('.nper-page').length);
      const page = Math.min(
        pages,
        Math.max(1, Math.round(reader.scrollLeft / width) + 1)
      );
      status.textContent = `${page}/${pages}`;
      status.title = `Page ${page} of ${pages}`;
      status.setAttribute('aria-label', status.title);
    } else {
      const max = Math.max(1, reader.scrollHeight - reader.clientHeight);
      const pct = Math.round((reader.scrollTop / max) * 100);
      status.textContent = `${Math.max(0, Math.min(100, pct))}%`;
      status.title = `Reading progress: ${status.textContent}`;
      status.setAttribute('aria-label', status.title);
    }
  }

  function showNotice(text, ms = 1800) {
    const root = document.getElementById('nper-root');
    if (!root) return;

    document.getElementById('nper-notice')?.remove();

    const n = document.createElement('div');
    n.id = 'nper-notice';
    n.textContent = text;
    (document.getElementById('nper-stage') || root).appendChild(n);

    setTimeout(() => n.remove(), ms);
  }

  // Use the visible part of the rotated reading surface, excluding the toolbar.
  function fitAaPanel() {
    const panel = document.getElementById('nper-panel');
    if (!panel?.classList.contains('open')) return;
    const rect = document.getElementById('nper-surface').getBoundingClientRect();
    const stage = panel.parentElement;
    const viewport = window.visualViewport;
    const x = viewport?.offsetLeft || 0, y = viewport?.offsetTop || 0;
    const a = readerPoint(Math.max(rect.left,x),Math.max(rect.top,y));
    const b = readerPoint(Math.min(rect.right,x + (viewport?.width || innerWidth)),
                          Math.min(rect.bottom,y + (viewport?.height || innerHeight)));
    const width = Math.floor(Math.abs(b.x-a.x)) - 16;
    const height = Math.floor(Math.abs(b.y-a.y)) - 16;
    if (width <= 0 || height <= 0) return;
    const half = Math.floor(width / 2);
    panel.style.right = (stage.clientWidth - Math.max(a.x,b.x) + 8) + 'px';
    panel.style.top = (Math.min(a.y,b.y) + 8) + 'px';
    panel.style.transform = 'none';
    panel.style.setProperty('--aa-height', height + 'px');
    // Try the full height on the right first. Only move past the midpoint
    // when the controls cannot fit at that width.
    const options = [
      [Math.min(370,half),half < 270,false,13],
      [Math.min(370,half),false,false,9],
      [Math.min(width,Math.max(half,286)),false,false,9],
      [Math.min(width,Math.max(half,506)),false,true,5],
      [Math.min(width,Math.max(half,560)),false,true,5]
    ];
    const controls = panel.querySelectorAll('button,label,output');
    for (let i=0; i<options.length; i++) {
      const [w,stack,split,rows] = options[i];
      if (w < 166 || (split && w < 360)) continue;
      panel.style.width = w + 'px';
      panel.classList.toggle('aa-stack',stack);
      panel.classList.toggle('aa-split',split);
      const space = height - (split ? 132 : stack ? 248 : 180);
      const size = Math.min(46,Math.max(i===4 ? 28 : 34,Math.floor(space/rows)));
      panel.style.setProperty('--control',size + 'px');
      if (panel.scrollHeight <= panel.clientHeight && panel.scrollWidth <= panel.clientWidth &&
          Array.from(controls).every(el=>el.scrollHeight <= el.clientHeight+1 && el.scrollWidth <= el.clientWidth+1)) return;
    }
    // Very short windows: scale the entire layout, keeping all controls reachable.
    const split = width > height;
    panel.classList.toggle('aa-split',split);
    panel.classList.remove('aa-stack');
    panel.style.setProperty('--control','32px');
    panel.style.width = Math.max(split ? 552 : 286,width) + 'px';
    panel.style.setProperty('--aa-height','auto');
    const scale = Math.min(1,width/panel.offsetWidth,height/panel.offsetHeight);
    panel.style.setProperty('--aa-height',Math.floor(height/scale) + 'px');
    panel.style.transform = 'scale(' + scale + ')';
  }

  function headerHeight() {
    return document.getElementById('nper-header')?.offsetHeight || 0;
  }

  function updateHeaderVisibility() {
    const root = document.getElementById('nper-root');
    if (!root) return;
    const offset = Math.max(0, window.scrollY);
    const fullscreen = isFullscreen();
    // Hide the entire row when the document leaves the top. Keep its box
    // in the flow so no text is moved, clipped or repaginated.
    root.classList.toggle('nper-reading', !fullscreen && offset > 1);
    const visibleHeight = fullscreen ? 0 : Math.max(0, headerHeight() - offset);
    const available = Math.floor(window.visualViewport?.height || window.innerHeight);
    root.style.setProperty('--panel-room', Math.max(100, available - visibleHeight - 16) + 'px');
    root.style.setProperty('--header-in-view', `${visibleHeight}px`);
    uiVisible = !fullscreen && offset <= 1;
    if (!fullscreen && !uiVisible) document.getElementById('nper-panel')?.classList.remove('open');
    else fitAaPanel();
  }

  function setUiVisible(visible) {
    if (!document.getElementById('nper-root') || isFullscreen()) return;
    window.scrollTo({ top:visible ? 0 : headerHeight(), left:0, behavior:'auto' });
    updateHeaderVisibility();
  }

  function normalizedChapterUrl(url) {
    try {
      const u = new URL(url, location.href);
      u.hash = '';
      return u.href;
    } catch {
      return String(url || '');
    }
  }

  function readingPositionKey(url = location.href) {
    return `${READING_POSITION_PREFIX}${normalizedChapterUrl(url)}`;
  }

  function saveReadingPosition() {
    if (!readingPositionReady) return;

    const reader = document.getElementById('nper-reader');
    if (!reader) return;

    const position = {
      mode:settings.mode,
      savedAt:Date.now()
    };

    const anchor = pendingOrientationAnchor || capturePageAnchor();
    if (anchor) position.anchor = anchor;
    if (settings.mode === 'paged') {

      const pages = Math.max(1, document.querySelectorAll('.nper-page').length);
      position.page = Math.max(
        0,
        Math.min(pages - 1, Math.round(reader.scrollLeft / pageWidth()))
      );
    } else {
      const max = Math.max(0, reader.scrollHeight - reader.clientHeight);
      position.scrollRatio = max > 0 ? reader.scrollTop / max : 0;
      position.scrollTop = reader.scrollTop;
    }

    try {
      localStorage.setItem(readingPositionKey(), JSON.stringify(position));
    } catch {}
  }

  function applySavedReadingPosition() {
    const reader = document.getElementById('nper-reader');
    if (!reader) return false;

    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(readingPositionKey()) || 'null');
    } catch {}

    if (!saved) return false;
    if (Number.isInteger(saved.anchor?.blockIndex) && saved.anchor.blockIndex >= 0 &&
        saved.anchor.blockIndex <= contentBlocks.length && Number.isInteger(saved.anchor.start) &&
        saved.anchor.start >= 0) {
      if (settings.mode === 'paged') paginateContent(saved.anchor);
      else restoreScrollAnchor(saved.anchor);
      return true;
    }
    if (saved.mode !== settings.mode) return false;

    if (settings.mode === 'paged') {
      if (Number.isFinite(Number(saved.page))) {
        const pages = Math.max(1, document.querySelectorAll('.nper-page').length);
        const page = Math.max(0, Math.min(pages - 1, Number(saved.page)));
        reader.scrollLeft = page * pageWidth();
      } else {
        return false;
      }
    } else {
      const max = Math.max(0, reader.scrollHeight - reader.clientHeight);
      const ratio = Number(saved.scrollRatio);
      if (Number.isFinite(ratio)) {
        reader.scrollTop = Math.max(0, Math.min(max, ratio * max));
      } else if (Number.isFinite(Number(saved.scrollTop))) {
        reader.scrollTop = Math.max(0, Math.min(max, Number(saved.scrollTop)));
      } else {
        return false;
      }
    }

    requestAnimationFrame(updateStatus);
    return true;
  }

  function rememberChapterLanding(url, target) {
    if (!url || !target) return;

    try {
      sessionStorage.setItem(
        CHAPTER_LANDING_KEY,
        JSON.stringify({
          url:normalizedChapterUrl(url),
          target,
          savedAt:Date.now()
        })
      );
    } catch {}
  }

  function applyPendingChapterLanding() {
    let pending = null;

    try {
      pending = JSON.parse(sessionStorage.getItem(CHAPTER_LANDING_KEY) || 'null');
    } catch {}

    if (!pending) return false;

    const isFresh = Date.now() - Number(pending.savedAt || 0) < 30000;
    const isThisChapter =
      normalizedChapterUrl(pending.url) === normalizedChapterUrl(location.href);

    if (!isFresh || !isThisChapter) {
      try {
        sessionStorage.removeItem(CHAPTER_LANDING_KEY);
      } catch {}
      return false;
    }

    const reader = document.getElementById('nper-reader');
    if (!reader) return false;

    if (pending.target === 'last') {
      if (settings.mode === 'paged') {
        const pages = Math.max(1, document.querySelectorAll('.nper-page').length);
        reader.scrollLeft = (pages - 1) * pageWidth();
      } else {
        reader.scrollTop = Math.max(0, reader.scrollHeight - reader.clientHeight);
      }
    }

    try {
      sessionStorage.removeItem(CHAPTER_LANDING_KEY);
    } catch {}

    requestAnimationFrame(updateStatus);
    return true;
  }

  function navigateChapter(url, direction, landingTarget = null) {
    if (url) {
      // Save this chapter before leaving it. Also mark the destination as an
      // intentional chapter change so an older saved position there does not
      // override the normal first/last-page navigation behaviour.
      saveReadingPosition();
      rememberChapterLanding(url, landingTarget || 'first');
      location.href = url;
      return;
    }

    showNotice(
      direction < 0
        ? 'No previous chapter was found.'
        : 'No next chapter was found.'
    );
  }

  function previousChapterAction() {
    const reader = document.getElementById('nper-reader');
    if (!reader) return;

    if (settings.mode === 'paged') {
      const width = pageWidth();
      const currentPage = Math.max(0, Math.round(reader.scrollLeft / width));

      // Always open the previous chapter.
      // - From page 1 of the current chapter: open the previous chapter on its last page.
      // - From page 2 or later: open the previous chapter on its first page.
      navigateChapter(
        prevUrl,
        -1,
        currentPage === 0 ? 'last' : null
      );
      return;
    }

    // Equivalent behaviour in scrolling mode:
    // at the very top -> previous chapter at the end;
    // otherwise -> previous chapter at the beginning.
    navigateChapter(
      prevUrl,
      -1,
      reader.scrollTop <= 4 ? 'last' : null
    );
  }

  function step(direction) {
    const reader = document.getElementById('nper-reader');
    if (!reader) return;

    if (settings.mode === 'paged') {
      const width = pageWidth();
      const pages = Math.max(1, document.querySelectorAll('.nper-page').length);
      const currentPage = Math.round(reader.scrollLeft / width);
      const targetPage = currentPage + direction;

      if (targetPage >= 0 && targetPage < pages) {
        reader.scrollLeft = targetPage * width;
        requestAnimationFrame(updateStatus);
        return;
      }

      navigateChapter(
        direction < 0 ? prevUrl : nextUrl,
        direction,
        direction < 0 ? 'last' : null
      );
    } else {
      const amount = Math.round(reader.clientHeight * 0.88);
      const max = Math.max(0, reader.scrollHeight - reader.clientHeight);
      const current = reader.scrollTop;
      const desired = Math.max(
        0,
        Math.min(max, current + direction * amount)
      );

      if (Math.abs(desired - current) > 4) {
        reader.scrollTop = desired;
        requestAnimationFrame(updateStatus);
        return;
      }

      navigateChapter(
        direction < 0 ? prevUrl : nextUrl,
        direction,
        direction < 0 ? 'last' : null
      );
    }
  }

  function readerDelta(dx, dy) {
    switch (readerRotation) {
      case 90: return { x:dy, y:-dx };
      case 180: return { x:-dx, y:-dy };
      case 270: return { x:-dy, y:dx };
      default: return { x:dx, y:dy };
    }
  }

  function readerPoint(clientX, clientY) {
    const root = document.getElementById('nper-root');
    const reader = document.getElementById('nper-reader');
    const bounds = document.getElementById('nper-surface').getBoundingClientRect();
    const point = readerDelta(
      clientX - (bounds.left + bounds.right) / 2,
      clientY - (bounds.top + bounds.bottom) / 2
    );
    return { x:point.x + reader.clientWidth / 2, y:point.y + reader.clientHeight / 2 };
  }

  function updateReaderOrientation() {
    const root = document.getElementById('nper-root');
    if (!root) return;
    // Preserve the paragraph being read before changing the page geometry.
    if (!pendingOrientationAnchor) pendingOrientationAnchor = capturePageAnchor();
    const quarterTurn = readerRotation % 180 !== 0;
    // The reading surface uses the large viewport, including the part below the fold.
    const surface = document.getElementById('nper-surface');
    const width = Math.max(1, quarterTurn ? surface.clientHeight : surface.clientWidth);
    const height = Math.max(1, quarterTurn ? surface.clientWidth : surface.clientHeight);
    root.style.setProperty('--stage-width', `${width}px`);
    root.style.setProperty('--stage-height', `${height}px`);
    root.style.setProperty('--reader-rotation', `${readerRotation}deg`);
    root.dataset.rotation = String(readerRotation);
    root.classList.toggle('nper-quarter-turn', quarterTurn);
    root.classList.toggle('nper-narrow', width <= 600);
    updateHeaderVisibility();
  }

  function updateFlipButton() {
    const button = document.getElementById('nper-flip');
    if (!button) return;

    button.textContent = 'V';
    button.title = `Rotate reader 90 degrees clockwise (currently ${readerRotation}°)`;
    button.setAttribute('aria-label', button.title);
  }

  function toggleFlip() {
    const root = document.getElementById('nper-root');
    if (!root) return;

    readerRotation = (readerRotation + 90) % 360;
    updateReaderOrientation();
    updateFlipButton();
    scheduleLayout(false);
    showNotice(`Reader orientation: ${readerRotation}°.`);
  }

  function isFullscreen() {
    return !!(
      document.fullscreenElement ||
      document.webkitFullscreenElement
    );
  }

  function clearReaderSelection() {
    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed) return;
    const root = document.getElementById('nper-root');
    if (root && (root.contains(selection.anchorNode) || root.contains(selection.focusNode))) {
      selection.removeAllRanges();
    }
  }

  function updateFullscreenButton() {
    const shortcutButton = document.getElementById('nper-fullscreen-shortcut');
    const active = isFullscreen();

    document.getElementById('nper-root')?.classList.toggle('nper-native-fullscreen', active);
    clearReaderSelection();

    if (shortcutButton) {
      shortcutButton.textContent = 'F';
      shortcutButton.title = active ? 'Exit fullscreen' : 'Enter fullscreen';
      shortcutButton.setAttribute(
        'aria-label',
        active ? 'Exit fullscreen' : 'Enter fullscreen'
      );
    }
  }

  async function toggleFullscreen() {
    const root = document.getElementById('nper-root');
    const panel = document.getElementById('nper-panel');
    if (!root) return;

    const before = pendingOrientationAnchor || capturePageAnchor();
    pendingOrientationAnchor = before;
    try {
      if (isFullscreen()) {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
          document.webkitExitFullscreen();
        }
        updateFullscreenButton();
        return;
      }

      scrollBeforeFullscreen = window.scrollY;
      if (root.requestFullscreen) {
        await root.requestFullscreen();
      } else if (root.webkitRequestFullscreen) {
        root.webkitRequestFullscreen();
      } else {
        pendingOrientationAnchor = null;
        showNotice('Fullscreen is not supported by this Firefox version.', 2600);
        return;
      }

      panel?.classList.remove('open');
      updateFullscreenButton();
    } catch (error) {
      pendingOrientationAnchor = null;
      console.warn('[NovelPhoenix Reader] Fullscreen request failed.', error);
      showNotice('Firefox did not allow fullscreen.', 2600);
    }
  }

  function bindUI() {
    const $ = id => document.getElementById(id);
    const reader = $('nper-reader');
    const root = $('nper-root');
    const surface = $('nper-surface');
    readerEvents?.abort();
    readerEvents = new AbortController();
    const listenerOptions = { signal:readerEvents.signal };

    const blockReaderSelection = e => {
      if (e.target.closest?.('input, select, option')) return;
      e.preventDefault();
      clearReaderSelection();
    };
    for (const type of ['selectstart', 'contextmenu', 'dragstart']) {
      root.addEventListener(type, blockReaderSelection, true);
    }
    document.addEventListener('selectionchange', clearReaderSelection, listenerOptions);

    let gesture = null;
    let suppressClickUntil = 0;
    let gestureClickPending = false;
    let lastPageTap = null;
    let swipeVisual = null;
    let swipeSettleTimer = 0;
    let finishSwipe = null;

    const clearSwipeVisual = () => {
      clearTimeout(swipeSettleTimer);
      finishSwipe = null;
      const visual = swipeVisual;
      swipeVisual = null;
      if (!visual) return;
      visual.track.style.setProperty('transition', visual.transition, visual.transitionPriority);
      visual.track.style.transform = visual.transform;
      visual.track.style.transformOrigin = visual.transformOrigin;
      reader.style.scrollSnapType = visual.scrollSnapType;
      root.classList.remove('nper-reverse-swipe');
    };

    const paintSwipeVisual = offset => {
      if (!swipeVisual) return;
      swipeVisual.track.style.transform =
        `translateX(${offset}px)${swipeVisual.reverse ? ' scaleX(-1)' : ''}`;
    };

    const updateSwipeVisual = (stroke, logicalDx) => {
      if (settings.mode !== 'paged' || stroke.chapterSwipe) return;
      if (!swipeVisual) {
        const track = $('nper-track');
        if (!track) return;
        const width = pageWidth();
        swipeVisual = {
          track,
          width,
          page:Math.round(reader.scrollLeft / width),
          reverse:pageDirectionSign() < 0,
          transform:track.style.transform,
          transformOrigin:track.style.transformOrigin,
          transition:track.style.transition,
          transitionPriority:track.style.getPropertyPriority('transition'),
          scrollSnapType:reader.style.scrollSnapType
        };
        reader.style.scrollSnapType = 'none';
        track.style.setProperty('transition', 'none', 'important');
        track.style.transformOrigin = `${reader.scrollLeft + width / 2}px 50%`;
        root.classList.toggle('nper-reverse-swipe', swipeVisual.reverse);
      }

      const direction = (logicalDx < 0 ? 1 : -1) * pageDirectionSign();
      const pages = Math.max(1, document.querySelectorAll('.nper-page').length);
      const targetPage = swipeVisual.page + direction;
      // Give chapter boundaries a little resistance rather than revealing
      // a full blank page. The release still opens the adjacent chapter.
      const offset = targetPage < 0 || targetPage >= pages ? logicalDx * 0.18 : logicalDx;
      paintSwipeVisual(Math.max(-swipeVisual.width, Math.min(swipeVisual.width, offset)));
    };

    const settleSwipeVisual = (offset, action = null) => {
      if (!swipeVisual) {
        action?.();
        return;
      }
      const finish = () => {
        if (finishSwipe !== finish) return;
        clearSwipeVisual();
        action?.();
      };
      finishSwipe = finish;

      // The requested page animation is explicit: keep its full duration even
      // when the device requests reduced motion. Linear motion stays visible
      // throughout the interval, instead of rushing most of the turn at first.
      swipeVisual.track.getBoundingClientRect();
      swipeVisual.track.style.setProperty(
        'transition', `transform ${SWIPE_ANIMATION_MS}ms linear`, 'important'
      );
      paintSwipeVisual(offset);
      swipeSettleTimer = setTimeout(finish, SWIPE_ANIMATION_MS + 20);
    };

    const turnPage = direction => {
      clearTimeout(centreTapTimer);
      centreTapTimer = 0;
      if (finishSwipe) finishSwipe();
      else clearSwipeVisual();
      // Taps and keyboard commands change page immediately. Only pointer
      // swipe gestures create a visual preview and the configured transition.
      step(direction);
    };

    const inTouchFreeZone = (x, y) => {
      const bounds = surface.getBoundingClientRect();
      const topGuard = $('nper-touch-free-top').getBoundingClientRect();
      const sideGuard = $('nper-touch-free-left').getBoundingClientRect();
      const guardHeight = Math.min(topGuard.width, topGuard.height);
      const guardWidth = Math.min(sideGuard.width, sideGuard.height);
      return x <= bounds.left + guardWidth || x >= bounds.right - guardWidth ||
        y <= bounds.top + guardHeight || y >= bounds.bottom - guardHeight;
    };

    // Edge guards cover the reading surface. Explicit controls remain
    // tappable at the screen edges without making those edges swipe zones.
    const isReaderControl = target => !!target.closest('#nper-panel') || (
      !!target.closest('button') && !!target.closest('#nper-toolbar')
    );

    const suppressGestureClick = () => {
      suppressClickUntil = Date.now() + 500;
      // Slow devices can deliver a synthetic click well after a swipe ends.
      // Block it until the next real interaction so it cannot cut the turn short.
      gestureClickPending = true;
      lastPageTap = null;
      clearTimeout(centreTapTimer);
      centreTapTimer = 0;
    };

    // Capture before any page, chapter or toolbar click handler runs. Keyboard
    // activation has detail=0 and remains available in the guarded strips.
    root.addEventListener('click', e => {
      if (e.detail === 0) return;
      if (gestureClickPending || Date.now() < suppressClickUntil || (
        inTouchFreeZone(e.clientX, e.clientY) && !isReaderControl(e.target)
      )) {
        e.preventDefault();
        e.stopImmediatePropagation();
        lastPageTap = null;
        return;
      }
      if ($('nper-panel').classList.contains('open') &&
          !e.target.closest('#nper-panel, #nper-header')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        $('nper-panel').classList.remove('open');
        lastPageTap = null;
        return;
      }
      finishSwipe?.();
    }, true);

    let holdTimer = 0;
    const cancelHold = () => {
      clearTimeout(holdTimer);
      holdTimer = 0;
    };
    readerEvents.signal.addEventListener('abort', cancelHold, { once:true });
    document.addEventListener('visibilitychange', cancelHold, listenerOptions);

    root.addEventListener('pointerdown', e => {
      cancelHold();
      if (!e.isPrimary || e.button !== 0) {
        gesture = null;
        suppressGestureClick();
        if (!finishSwipe) clearSwipeVisual();
        return;
      }
      const startsInGuard = !e.target.closest('#nper-header') && inTouchFreeZone(e.clientX, e.clientY);
      if (startsInGuard && !isReaderControl(e.target)) {
        gesture = null;
        suppressGestureClick();
        if (!finishSwipe) clearSwipeVisual();
        e.preventDefault();
        return;
      }

      // Only a valid new interaction can interrupt a pending page turn.
      // Touching a protected edge must not cut its animation short.
      if (finishSwipe) finishSwipe();
      else clearSwipeVisual();
      suppressClickUntil = 0;
      gestureClickPending = false;
      // Sliders, selects and scrolling inside the settings panel keep their
      // own gestures. Every part of the reading surface uses this handler.
      if (e.target.closest('#nper-panel')) {
        gesture = null;
        return;
      }
      // A native vertical scroll can also start in the header itself.
      if (e.target.closest('#nper-header') && !e.target.closest('#nper-prev, #nper-next')) {
        gesture = null;
        return;
      }

      gesture = {
        pointerId:e.pointerId,
        x:e.clientX,
        y:e.clientY,
        moved:false,
        cancelled:false,
        controlTapOnly:startsInGuard,
        scrollTop:reader.scrollTop,
        chapterSwipe:!!e.target.closest('#nper-prev, #nper-next')
      };
      if (!isFullscreen() || !reader.contains(e.target) ||
          $('nper-panel').classList.contains('open')) return;
      const x = readerPoint(e.clientX,e.clientY).x / pageWidth();
      if (x <= .33 || x >= .67) return;
      const press = gesture;
      holdTimer = setTimeout(() => {
        holdTimer = 0;
        if (gesture !== press || press.moved || press.cancelled || !root.isConnected ||
            !isFullscreen() || document.hidden || $('nper-panel').classList.contains('open')) return;
        gesture = null;
        suppressGestureClick();
        const panel = $('nper-panel');
        $('nper-profile').value = 'full';
        panel.classList.add('open');
        panel.scrollTop = 0;
        syncControls();
      }, 1000);
    }, true);

    root.addEventListener('pointermove', e => {
      if (!gesture || e.pointerId !== gesture.pointerId) return;
      const delta = readerDelta(e.clientX - gesture.x, e.clientY - gesture.y);
      const dx = delta.x;
      const dy = delta.y;
      if (Math.hypot(dx, dy) > 10) {
        cancelHold();
        gesture.moved = true;
        suppressGestureClick();
      }
      if (gesture.controlTapOnly) return;
      // A stroke entering any protected strip cannot turn a page, even
      // if it subsequently moves back into the active reading area.
      if (!gesture.chapterSwipe && inTouchFreeZone(e.clientX, e.clientY)) {
        gesture.cancelled = true;
        suppressGestureClick();
        clearSwipeVisual();
      }
      if (!gesture.cancelled && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.25) {
        updateSwipeVisual(gesture, dx);
      } else if (!gesture.cancelled && settings.mode === 'scroll' && readerRotation % 180 !== 0 &&
        Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx) * 1.25) {
        // Native touch scrolling uses the physical axes. Map vertical reading
        // movement explicitly when the text is turned onto its side.
        reader.scrollTop = Math.max(0, Math.min(
          reader.scrollHeight - reader.clientHeight, gesture.scrollTop - dy
        ));
        e.preventDefault();
      }
    }, true);

    root.addEventListener('pointerup', e => {
      if (!gesture || e.pointerId !== gesture.pointerId) return;
      cancelHold();
      const finished = gesture;
      gesture = null;
      const delta = readerDelta(e.clientX - finished.x, e.clientY - finished.y);
      const dx = delta.x;
      const dy = delta.y;
      if (finished.moved || Math.hypot(dx, dy) > 10) suppressGestureClick();
      if (finished.controlTapOnly) return;
      if (finished.cancelled || (!finished.chapterSwipe && inTouchFreeZone(e.clientX, e.clientY))) {
        suppressGestureClick();
        clearSwipeVisual();
        return;
      }
      if (Math.abs(dx) < 48 || Math.abs(dx) <= Math.abs(dy) * 1.25) {
        settleSwipeVisual(0);
        return;
      }

      e.preventDefault();
      suppressGestureClick();
      const direction = (dx < 0 ? 1 : -1) * pageDirectionSign();
      if (finished.chapterSwipe) {
        if (direction < 0) previousChapterAction();
        else navigateChapter(nextUrl, 1);
      } else {
        updateSwipeVisual(finished, dx);
        const pages = Math.max(1, document.querySelectorAll('.nper-page').length);
        const targetPage = swipeVisual ? swipeVisual.page + direction : -1;
        if (swipeVisual && targetPage >= 0 && targetPage < pages) {
          settleSwipeVisual(-direction * pageDirectionSign() * swipeVisual.width, () => step(direction));
        } else {
          // step() also opens the adjacent chapter at the first/last page.
          clearSwipeVisual();
          step(direction);
        }
      }
    }, true);

    root.addEventListener('pointercancel', e => {
      if (!gesture || e.pointerId !== gesture.pointerId) return;
      cancelHold();
      gesture = null;
      suppressGestureClick();
      clearSwipeVisual();
    }, true);

    $('nper-chapters').addEventListener('click', () => {
      location.href = chaptersUrl();
    });

    $('nper-aa').addEventListener('click', () => {
      clearTimeout(centreTapTimer);
      centreTapTimer = 0;
      updateHeaderVisibility();
      if (isFullscreen() || !uiVisible) return;
      const panel = $('nper-panel');
      if (panel.classList.toggle('open')) {
        $('nper-profile').value = 'normal';
        panel.scrollTop = 0;
        syncControls();
      }
    });
    $('nper-profile').addEventListener('change', syncControls);

    $('nper-flip').addEventListener('click', toggleFlip);

    $('nper-page-direction').addEventListener('click', () => {
      settings.pageTurnDirection = settings.pageTurnDirection === 'left' ? 'right' : 'left';
      lastPageTap = null;
      saveSettings();
      syncControls();
    });

    $('nper-fullscreen-shortcut').addEventListener('click', toggleFullscreen);

    $('nper-exit').addEventListener('click', exitReader);

    $('nper-hide-ui').addEventListener('click', () => {
      $('nper-panel').classList.remove('open');
      setUiVisible(false);
    });

    // Edge tapping can still be switched between single tap and double tap.
    const addPageTap = (element, action, maxDelay = 360) => {
      element.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();

        if (settings.pageTapMode === 'single') {
          lastPageTap = null;
          action();
          return;
        }

        const now = Date.now();
        if (lastPageTap?.element === element && now - lastPageTap.time <= maxDelay) {
          lastPageTap = null;
          action();
          return;
        }

        lastPageTap = { element, time:now };
      });
    };

    addPageTap($('nper-left'), () => {
      turnPage(-pageDirectionSign());
    });

    addPageTap($('nper-right'), () => {
      turnPage(pageDirectionSign());
    });

    $('nper-prev').addEventListener('click', () => {
      previousChapterAction();
    });

    $('nper-next').addEventListener('click', () => {
      navigateChapter(nextUrl, 1);
    });

    $('nper-page-tap-mode').addEventListener('click', () => {
      aaProfile().pageTapMode = aaProfile().pageTapMode === 'single' ? 'double' : 'single';
      lastPageTap = null;
      saveSettings();
      syncControls();
    });

    const nudgeRange = (rangeId, direction) => {
      const range = $(rangeId);
      if (!range) return;

      const current = Number(range.value);
      const min = Number(range.min);
      const max = Number(range.max);
      const stepSize = Number(range.step) || 1;
      const decimals = (String(range.step).split('.')[1] || '').length;
      const next = Math.max(min, Math.min(max, current + direction * stepSize));

      range.value = decimals > 0 ? next.toFixed(decimals) : String(Math.round(next));
      range.dispatchEvent(new Event('input', { bubbles:true }));
    };

    $('nper-font-minus').addEventListener('click', () => nudgeRange('nper-font-size', -1));
    $('nper-font-plus').addEventListener('click', () => nudgeRange('nper-font-size', 1));
    $('nper-line-minus').addEventListener('click', () => nudgeRange('nper-line-height', -1));
    $('nper-line-plus').addEventListener('click', () => nudgeRange('nper-line-height', 1));
    $('nper-margin-minus').addEventListener('click', () => nudgeRange('nper-margin', -1));
    $('nper-margin-plus').addEventListener('click', () => nudgeRange('nper-margin', 1));
    $('nper-weight-minus').addEventListener('click', () => nudgeRange('nper-weight', -1));
    $('nper-weight-plus').addEventListener('click', () => nudgeRange('nper-weight', 1));

    $('nper-font-size').addEventListener('input', e => {
      aaProfile().fontSize = Number(e.target.value);
      commitAa();
    });

    $('nper-line-height').addEventListener('input', e => {
      aaProfile().lineHeight = Number(e.target.value);
      commitAa();
    });

    $('nper-margin').addEventListener('input', e => {
      aaProfile().margin = Number(e.target.value);
      commitAa();
    });

    $('nper-weight').addEventListener('input', e => {
      aaProfile().boldness = Number(e.target.value);
      commitAa();
    });

    $('nper-font').addEventListener('change', e => {
      aaProfile().font = e.target.value;
      commitAa();
    });

    $('nper-show-italics').addEventListener('click', () => {
      aaProfile().showOriginalItalics = !aaProfile().showOriginalItalics;
      commitAa();
    });

    $('nper-show-bold').addEventListener('click', () => {
      aaProfile().showOriginalBold = !aaProfile().showOriginalBold;
      commitAa();
    });

    $('nper-mode').addEventListener('change', e => {
      aaProfile().mode = e.target.value;
      commitAa();
    });

    $('nper-theme').addEventListener('change', e => {
      aaProfile().theme = e.target.value;
      commitAa();
    });

    let snapTimer = null;

    reader.addEventListener('scroll', () => {
      updateStatus();

      clearTimeout(positionSaveTimer);
      positionSaveTimer = setTimeout(saveReadingPosition, 180);

      if (settings.mode !== 'paged') return;

      clearTimeout(snapTimer);
      snapTimer = setTimeout(() => {
        snapToNearestPage();
      }, 110);
    }, { passive:true });

    reader.addEventListener('touchend', () => {
      if (settings.mode !== 'paged') return;
      clearTimeout(snapTimer);
      snapTimer = setTimeout(snapToNearestPage, 40);
    }, { passive:true });

    reader.addEventListener('pointerup', () => {
      if (settings.mode !== 'paged') return;
      clearTimeout(snapTimer);
      snapTimer = setTimeout(snapToNearestPage, 40);
    }, { passive:true });

    const handleFullscreenChange = () => {
      cancelHold();
      if (!$('nper-root')) return;
      if (finishSwipe) finishSwipe();
      else clearSwipeVisual();
      const active = isFullscreen();
      const leaving = wasNativeFullscreen && !active;
      if (active === wasNativeFullscreen) return;
      pendingOrientationAnchor ||= capturePageAnchor();
      clearTimeout(snapTimer);
      clearTimeout(positionSaveTimer);
      wasNativeFullscreen = active;
      fullProfile ||= {...normalProfile};
      fullProfile.pageTurnDirection = normalProfile.pageTurnDirection;
      settings = active ? fullProfile : normalProfile;
      clearTimeout(centreTapTimer);
      centreTapTimer = 0;
      $('nper-panel').classList.remove('open');
      updateFullscreenButton();
      updateReaderOrientation();
      applySettings(false);
      if (leaving) requestAnimationFrame(() => {
        if (!$('nper-root') || isFullscreen()) return;
        window.scrollTo(0, Math.min(scrollBeforeFullscreen, headerHeight()));
        updateHeaderVisibility();
      });
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange, listenerOptions);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange, listenerOptions);

    document.addEventListener('keydown', e => {
      if (!document.getElementById('nper-root')) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Escape') {
        if (finishSwipe) finishSwipe();
        else clearSwipeVisual();
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopImmediatePropagation();
        turnPage(-pageDirectionSign());
      }

      if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopImmediatePropagation();
        turnPage(pageDirectionSign());
      }

      if (e.key === 'Escape') {
        $('nper-panel').classList.remove('open');
        setUiVisible(true);
      }
    }, true);

    reader.addEventListener('click', e => {
      if (inTouchFreeZone(e.clientX, e.clientY) && e.detail !== 0) return;
      const x = readerPoint(e.clientX, e.clientY).x / pageWidth();
      if (x <= 0.33 || x >= 0.67) return;
      e.stopPropagation();
      // A single center tap has no action.
      // The fullscreen call happens directly in the second trusted click:
      // Firefox requires this user activation and may reject delayed requests.
      if (centreTapTimer) {
        clearTimeout(centreTapTimer);
        centreTapTimer = 0;
        $('nper-panel').classList.remove('open');
        toggleFullscreen();
      } else {
        centreTapTimer = setTimeout(() => {
          centreTapTimer = 0;
        }, CENTRE_DOUBLE_TAP_MS);
      }
    });

    window.addEventListener('pageshow', updateHeaderVisibility, listenerOptions);
    document.addEventListener('scrollend', updateHeaderVisibility, listenerOptions);
    window.addEventListener('scroll', () => {
      updateHeaderVisibility();
      if (centreTapTimer) {
        clearTimeout(centreTapTimer);
        centreTapTimer = 0;
      }
    }, { passive:true, ...listenerOptions });

    function onViewportResize() {
      if (!$('nper-root')) return;
      updateHeaderVisibility();
      const changed = () => {
        const sideways = readerRotation % 180 !== 0;
        return (sideways ? surface.clientHeight : surface.clientWidth) !== $('nper-stage').clientWidth ||
               (sideways ? surface.clientWidth : surface.clientHeight) !== $('nper-stage').clientHeight;
      };
      cancelAnimationFrame(resizeFrame);
      if (!changed()) return;
      resizeFrame = requestAnimationFrame(() => {
        if (!root.isConnected || !changed()) return;
        if (finishSwipe) finishSwipe();
        else clearSwipeVisual();
        updateReaderOrientation();
        if (settings.mode === 'paged' && readingPositionReady && !layoutFrame) {
          layoutContent(false);
        } else if (settings.mode === 'scroll' && !layoutFrame) {
          pendingOrientationAnchor = null;
          updateStatus();
        }
      });
    }
    window.addEventListener('resize', onViewportResize, listenerOptions);
    window.visualViewport?.addEventListener('resize', onViewportResize, listenerOptions);

    window.addEventListener('pagehide', saveReadingPosition, listenerOptions);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') saveReadingPosition();
    });
  }

  async function exitReader() {
    saveReadingPosition();

    const before = pendingOrientationAnchor || capturePageAnchor();
    pendingOrientationAnchor = before;
    try {
      if (isFullscreen()) {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
          document.webkitExitFullscreen();
        }
      }
    } catch {}

    cancelAnimationFrame(layoutFrame);
    cancelAnimationFrame(resizeFrame);
    clearTimeout(positionSaveTimer);
    clearTimeout(centreTapTimer);
    centreTapTimer = 0;
    readerEvents?.abort();
    currentPageKey = previousPages = null;
    readerRotation = 0;
    pendingOrientationAnchor = null;
    readingPositionReady = false;
    document.getElementById('nper-root')?.remove();
    document.getElementById('nper-style')?.remove();
    document.documentElement.classList.remove('nper-document-flow');
    window.scrollTo(0, originalDocumentScroll);
  }

  function init() {
    if (document.getElementById('nper-root')) return true;
    if (!looksLikeChapterPage()) return false;

    const root = findContentRoot();

    if (!root) {
      if (isInk) return false;
      console.warn('[NovelPhoenix Reader] Could not identify chapter content yet.');
      return false;
    }

    contentBlocks = extractBlocks(root);

    const totalChars = contentBlocks.reduce(
      (n, b) => n + b.text.length,
      0
    );

    if ((isRoyalRoad || isInk) ? !contentBlocks.length : contentBlocks.length < 2 || totalChars < 300) {
      console.warn(
        '[NovelPhoenix Reader] Chapter extraction looked incomplete. Waiting for page content.'
      );
      return false;
    }

    // Show the compact toolbar when a chapter is opened.
    // Hiding the controls still works for the current chapter, but the next
    // chapter starts with them visible again so fullscreen is only one tap away.
    settings.controlsHidden = false;
    uiVisible = true;

    prevUrl = null;
    nextUrl = null;
    detectNavigation();
    buildUI(getChapterInfo());
    return true;
  }

  function boot() {
    if (isInk) {
      // Only start when the site has displayed its chapter. Keep sign-in
      // and pending translation screens usable, including after a long wait.
      if (init()) return;
      const watcher = new MutationObserver(() => {
        if (init()) watcher.disconnect();
      });
      watcher.observe(document.querySelector('main') || document.body, {
        subtree:true, childList:true, characterData:true, attributes:true,
        attributeFilter:['hidden','aria-hidden','style','class']
      });
      return;
    }
    let attempts = 0;
    const maxAttempts = 12;

    const tryInit = () => {
      attempts += 1;
      if (init()) return;
      if (attempts < maxAttempts) {
        setTimeout(tryInit, attempts < 4 ? 250 : 600);
      }
    };

    tryInit();

    const observer = new MutationObserver(() => {
      if (document.getElementById('nper-root')) {
        observer.disconnect();
        return;
      }
      if (looksLikeChapterPage() && init()) observer.disconnect();
    });

    observer.observe(document.documentElement, { childList:true, subtree:true });
    setTimeout(() => observer.disconnect(), 12000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once:true });
  } else {
    boot();
  }
})();
