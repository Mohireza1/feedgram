const VIDEO_ID = /^[\w-]{11}$/;
const CARD_RENDERERS = new Set([
  'videoRenderer', 'gridVideoRenderer', 'compactVideoRenderer', 'videoCardRenderer',
  'lockupViewModel', 'tileRenderer',
]);
const FEED_CONTAINERS = new Set([
  'richGridRenderer', 'richItemRenderer', 'richSectionRenderer', 'richShelfRenderer',
  'sectionListRenderer', 'itemSectionRenderer', 'shelfRenderer', 'gridRenderer',
  'horizontalListRenderer', 'expandedShelfContentsRenderer', 'gridShelfViewModel',
  'singleColumnBrowseResultsRenderer', 'twoColumnBrowseResultsRenderer',
  'tvBrowseRenderer', 'tvSurfaceContentRenderer', 'tvSecondaryNavRenderer',
  'tvSurfaceShelfRenderer', 'tvShelfRenderer', 'tvGridRenderer', 'tvItemSectionRenderer',
  'tabRenderer', 'expandableTabRenderer', 'appendContinuationItemsAction',
  'reloadContinuationItemsCommand', 'richGridContinuation', 'sectionListContinuation',
  'gridContinuation', 'itemSectionContinuation',
]);
const CHILD_FIELDS = new Set(['contents', 'content', 'items', 'continuationItems', 'shelves']);
const FLAG_FIELDS = [
  'thumbnailOverlays', 'contentImage', 'badges', 'badge', 'displayAnnotations',
  'thumbnailOverlay', 'style', 'styleName', 'tileStyle',
];

function isExcludedMarker(value) {
  if (typeof value === 'string') {
    return /(?:^|_)(?:LIVE(?:_NOW)?|UPCOMING|SHORTS|SHORT_FORM|PREMIERE|STREAMING)(?:_|$)/.test(value);
  }
  if (Array.isArray(value)) return value.some(isExcludedMarker);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => {
    if (['badgeStyle', 'style', 'iconType', 'badgeType', 'tileStyle', 'styleName'].includes(key)) {
      return isExcludedMarker(child);
    }
    if (key === 'badgeText' || key === 'text' || key === 'label') {
      const label = typeof child === 'string' ? child : child?.simpleText;
      return /^(?:live(?: now)?|upcoming|premieres(?: in| on)?|shorts)$/i.test(label ?? '');
    }
    return child && typeof child === 'object' && isExcludedMarker(child);
  });
}

function cardId(type, card) {
  if (type === 'lockupViewModel' && card.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') return;
  if (card.isLiveNow || card.isUpcoming || card.isShorts || card.upcomingEventData ||
      FLAG_FIELDS.some((field) => isExcludedMarker(card[field]))) return;
  const command = card.navigationEndpoint ?? card.onSelectCommand ??
    card.rendererContext?.commandContext?.onTap?.innertubeCommand;
  if (command?.reelWatchEndpoint || command?.shortsWatchEndpoint ||
      command?.commandMetadata?.webCommandMetadata?.url?.startsWith('/shorts/')) return;
  if (type === 'tileRenderer' && !command?.watchEndpoint && !/VIDEO$/.test(card.contentType ?? '')) return;
  const id = card.videoId ?? command?.watchEndpoint?.videoId ?? card.contentId;
  return typeof id === 'string' && VIDEO_ID.test(id) ? id : undefined;
}

function selectedTab(tabs) {
  return tabs.find((entry) => entry?.tabRenderer?.selected || entry?.expandableTabRenderer?.selected) ??
    tabs.find((entry) => entry?.tabRenderer?.endpoint?.browseEndpoint?.browseId === 'FEwhat_to_watch') ??
    tabs.find((entry) => entry?.tabRenderer?.content || entry?.expandableTabRenderer?.content);
}

export function extractHomePage(data) {
  const ids = [];
  let token;
  let recognized = false;
  function visit(node) {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [type, value] of Object.entries(node)) {
      if (!value || typeof value !== 'object') continue;
      if (CARD_RENDERERS.has(type)) {
        const id = cardId(type, value);
        if (id) ids.push(id);
      } else if (type === 'continuationItemRenderer') {
        token ??= value.continuationEndpoint?.continuationCommand?.token ??
          value.button?.buttonRenderer?.command?.continuationCommand?.token;
      } else if (FEED_CONTAINERS.has(type)) {
        recognized = true;
        if (Array.isArray(value.tabs)) visit(selectedTab(value.tabs));
        for (const [key, child] of Object.entries(value)) {
          if (CHILD_FIELDS.has(key)) visit(child);
        }
        token ??= value.continuations?.[0]?.nextContinuationData?.continuation;
      }
    }
  }
  visit(data?.contents);
  visit(data?.continuationContents);
  visit(data?.onResponseReceivedActions);
  visit(data?.onResponseReceivedCommands);
  visit(data?.onResponseReceivedEndpoints);
  return { ids, token, recognized };
}

export async function collectHomeVideos(firstPage, loadPage) {
  const seenIds = new Set();
  const seenTokens = new Set();
  let page = firstPage;
  for (let continuation = 0; continuation <= 4; continuation++) {
    const { ids, token } = extractHomePage(page);
    for (const id of ids) {
      seenIds.add(id);
      if (seenIds.size === 10) return [...seenIds];
    }
    if (continuation === 4 || typeof token !== 'string' || seenTokens.has(token)) break;
    seenTokens.add(token);
    page = await loadPage(token);
  }
  return [...seenIds];
}
