// ---- the mirror's reconciler -------------------------------------------------------------------
//
// Measured in chromium, on every way there is to update text under a selection:
//
//   el.replaceChildren(...)  -> every range inside collapses to (el, 0)
//   node.data = next         -> every range inside collapses to (node, 0)   [spec: replaceData]
//   node.appendData(extra)   -> ranges are untouched
//
// So a node cannot be rewritten without moving what is anchored in it, and what decides whether the
// reader notices is the BLAST RADIUS. `ansiFragment` emits one span per styled RUN and a run spans
// newlines, so a pane with no colour in it is ONE text node holding the whole buffer: a change on
// the last line moved a caret sitting on line 3 to the top of the output. That is the reported bug.
// A touch drag leaves a CARET behind -- and the freeze deliberately ignores carets, because
// freezing on the collapsed range every tap leaves behind would stop the mirror for good -- so the
// tick rebuilt the buffer, the caret came back at (el, 0), and the reader's next drag highlighted
// the FIRST LINE. Collie polls the same mirror every few seconds with no selection code at all,
// because React renders one keyed node per line: a change on line 7 never touches line 3's node.
//
// So the mirror is a line per span from here on, and an update is a reconcile:
//   - identical content              -> no DOM at all (most ticks: an idle pane repeats itself)
//   - the buffer scrolled by k lines -> the lines that stayed keep their NODES (mirrorShift)
//   - a line that only grew          -> appendData, the one range-safe mutation
//   - a line rewritten              -> that LINE rebuilds; the rest of the buffer is not touched
//
// The newline between two lines is a text node BETWEEN the spans rather than inside one, so
// `el.textContent` is byte-identical to the old flat render -- doSearch counts offsets in it.

// A box-drawing rule row -- an editor box border, one glyph per terminal column -- is ONE terminal
// row of the pty's width, and soft-wrapping it turns a single frame into one purple rule per
// wrapped row. Only a line whose whole visible text is glyphs and spaces is a rule: prose that
// merely contains a `│` or a `─` still has to wrap, which is what makes a wide pane readable on a
// phone. ANSI styling is ignored on purpose -- the classification is about the row, not its colour.
function mirrorLineClass(line) {
  return /^ *[\u2500-\u257F][\u2500-\u257F ]*$/.test(line.textContent)
    ? 'term-line term-rule' : 'term-line';
}

function mirrorLineNodes(content) {
  const lines = [];
  let line = document.createElement('span');
  line.className = 'term-line';
  // Snapshotted, because appendChild MOVES a node out of the live NodeList being walked.
  for (const run of [...ansiFragment(content).childNodes]) {
    const text = run.textContent;
    // A run that does not straddle a newline -- almost all of them -- is adopted whole rather than
    // cloned. Measured on a 1000-line coloured buffer, that is the difference between building 5000
    // nodes a tick and 3000.
    if (!text.includes('\n')) { line.appendChild(run); continue; }
    const parts = text.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) {
        lines.push(line);
        line = document.createElement('span');
        line.className = 'term-line';
      }
      if (!parts[i]) continue;
      const piece = run.cloneNode(false);   // same tag, same inline style, no children
      piece.textContent = parts[i];
      line.appendChild(piece);
    }
  }
  lines.push(line);
  for (const node of lines) node.className = mirrorLineClass(node);
  return lines;
}

// Same run, meaning the same box with the same styling -- its TEXT is compared separately, because
// text is the part that can sometimes be healed instead of replaced.
function mirrorSameRun(a, b) {
  return a.nodeName === b.nodeName
    && (a.nodeType !== 1 || a.getAttribute('style') === b.getAttribute('style'));
}

function mirrorTextNode(node) {
  if (node.nodeType === 3) return node;
  return node.childNodes.length === 1 && node.firstChild.nodeType === 3 ? node.firstChild : null;
}

// One line against what it should say. Returns whether the DOM moved.
function mirrorPatchLine(line, want) {
  const have = [...line.childNodes], next = [...want.childNodes];
  // A patch can turn a rule row into prose (the editor closed) or prose into a rule (it opened), and
  // the node is reused when the text only grew -- so the class is synced from the wanted line every
  // time. An attribute write moves no range, so this is safe with a caret or a selection inside.
  if (line.className !== want.className) line.className = want.className;
  let i = 0, changed = false;
  for (; i < have.length && i < next.length; i++) {
    const a = have[i], b = next[i];
    if (!mirrorSameRun(a, b)) break;
    const was = a.textContent, now = b.textContent;
    if (was === now) continue;
    const text = mirrorTextNode(a);
    if (!text || !now.startsWith(was)) break;
    text.appendData(now.slice(was.length));
    changed = true;
  }
  if (i < have.length) { line.replaceChildren(...next); return true; }
  for (; i < next.length; i++) { line.appendChild(next[i]); changed = true; }
  return changed;
}

// How far the buffer scrolled between two reads, or 0. A terminal that printed k lines reports the
// same text k rows up, and every line that stayed is a node that can stay with it -- which is the
// only way a range survives a pane that is actually working. Verified in FULL before it is acted on,
// since a wrong k would delete lines that are still on screen, and capped because a jump of more
// than a screenful is a repaint rather than a scroll.
const MIRROR_SHIFT_MAX = 64;
function mirrorShift(have, want) {
  if (have.length !== want.length) return 0;
  for (let k = 1; k <= Math.min(MIRROR_SHIFT_MAX, have.length - 1); k++) {
    let all = true;
    for (let i = 0; i + k < have.length; i++) {
      if (have[i + k] !== want[i]) { all = false; break; }
    }
    if (all) return k;
  }
  return 0;
}

// A caret in a line that is about to be deleted is DROPPED, not left to fall back to (el, 0) --
// which is precisely where the reader's next drag would extend from, highlighting the first line of
// the output. Only ever a caret: a real selection stops the whole patch before it starts.
function mirrorDropCaretIn(node) {
  const sel = window.getSelection && window.getSelection();
  if (!sel || !sel.rangeCount || !sel.isCollapsed) return;
  if (node.contains(sel.anchorNode)) sel.removeAllRanges();
}

// Returns whether anything changed, because the scroll fix-up above -- which pins an unscrolled
// mirror to the bottom -- is only owed on a change.
function mirrorPatch(el, content) {
  if (el.__mirror === content) return false;
  const want = mirrorLineNodes(content);
  // The older-conversation block is the one thing inside this scroller that is NOT output: it is
  // built by renderOlder() and paged by the reader, and the reconciler below must neither count it
  // as a line nor rewrite it. Skipping it is cheaper and safer than giving the phone a second
  // scroller to drag.
  const kept = el.firstElementChild && el.firstElementChild.id === 'termOlder'
    ? el.firstElementChild : null;
  const lines = [...el.children].slice(kept ? 1 : 0);
  // n spans with the n-1 newlines between them is the structure this function builds. Anything else
  // -- the initial "Loading…", a search rewrite, a pane opened before any of this ran -- is built
  // from scratch rather than reconciled against.
  if (el.__mirror == null || !lines.length || el.childNodes.length - (kept ? 1 : 0)
      !== 2 * lines.length - 1) {
    el.__mirror = content;
    const flat = [];
    want.forEach((node, i) => { if (i) flat.push(document.createTextNode('\n')); flat.push(node); });
    el.replaceChildren(...(kept ? [kept, ...flat] : flat));
    return true;
  }
  el.__mirror = content;
  let changed = false;
  const shift = mirrorShift(lines.map(l => l.textContent), want.map(l => l.textContent));
  for (let i = 0; i < shift; i++) {
    const gap = lines[i].nextSibling;          // the newline that followed it
    mirrorDropCaretIn(lines[i]);
    lines[i].remove();
    if (gap && gap.nodeType === 3) gap.remove();
    changed = true;
  }
  lines.splice(0, shift);
  const shared = Math.min(lines.length, want.length);
  for (let i = 0; i < shared; i++) if (mirrorPatchLine(lines[i], want[i])) changed = true;
  for (let i = lines.length - 1; i >= want.length; i--) {
    const gap = lines[i].previousSibling;
    mirrorDropCaretIn(lines[i]);
    lines[i].remove();
    if (gap && gap.nodeType === 3) gap.remove();
    changed = true;
  }
  for (let i = lines.length; i < want.length; i++) {
    if (el.childNodes.length) el.appendChild(document.createTextNode('\n'));
    el.appendChild(want[i]);
    changed = true;
  }
  return changed;
}

// The interval's whole body, named so the rule can be measured rather than read. The read is not
// even sent while a selection is held: it would cost the relay a herdr call -- an SSH round trip
// for a remote host -- to fetch content this tick has already decided it may not render.
function mirrorTick() {
  // History does not change under you. Once the reader has paged back, the live screen is no
  // longer what is on display, so there is nothing for a tick to keep up to date.
  if (!paneFollowing) return;
  if (selectionInside(document.getElementById('termContent'))) return;
  refreshPane();
}

function closeTerminal() { navClose('terminal', hideTerminal); }

function hideTerminal() {
  hideActivePane(); clearInterval(refreshInterval); markOpenCard(); resetOlder();
  renderMoreRow();
  document.getElementById('terminalView').classList.remove('active');
  document.getElementById('agentListView').style.display = '';
}

// The mirror's scrollback window. herdr clamps pane.read at ~1000 lines and doesn't say so --
// 1000, 1500 and 5000 all come back with the same 1000 rows -- so the old 5000 ceiling only ever
// bought bigger requests that fetched nothing new. The relay refuses to pretend as well
// (relay/herdr_relay.py, MAX_READ_LINES), so PANE_LINES_MAX is the whole of what exists.
//
// BASE is what the 3s tick reads while following, and it stays small: a 1000-line tick is 125.7KB
// every 3 seconds down the tunnel, 42KB/s, for output behind the reader. Depth is on demand
// instead, and "on demand" is ONE tap (loadMore), not a step.
//
// Measured on a 390x844 phone, mirroring a 1000-row shell pane: base font 12.24px, line-height
// 16.52px, .term-content 705px tall and 6610px of scrollHeight at 200 rows -- long lines wrap, so
// 1000 pane rows render as ~2003 visual rows and 33051px. 200 is ~8 screens of history and 1000 is
// ~47 of them.
// BASE doubled from 200 to 400 on request: a phone shows ~40 rows at a time, so 400 rows is ten
// screens of history to scroll back through before anything has to be asked for. Measured on this
// host at 07:4x: pane w6:p99 — an agent pane whose `scroll.max_offset_from_bottom` is 0 — answers
// `pane read --lines 400 --source recent` with 399 rows, 398 of them non-blank. 200 was half of
// what was sitting there for free.
const PANE_LINES_BASE = 400, PANE_LINES_MAX = 1000;
let paneLines = PANE_LINES_BASE;

// How deep a scrollback read on the open pane could ever go (relay: `scrollback`, from herdr's
// scroll.max_offset_from_bottom). 0 means herdr retained nothing behind the viewport, so "load
// older" can never return a line it doesn't already have. undefined means an older relay that
// doesn't report it: stay permissive.
//
// This is NOT a way to tell an agent pane from a terminal, and the mirror must not read it as one.
// It used to: an agent TUI runs on the alternate screen, so every agent pane herdr 0.8.0 reported
// answered 0, and the read source was picked off that. On 0.8.2 the number is not even stable for
// one pane: an earlier measurement on this host had 9 of 10 agent panes reporting a ring (151, 434,
// 594, 938, 1262, 1267, 1400, 1662, 8439), a later one had all 9 reporting 0 -- same host, same
// herdr, and w5:p1 is in both sets.
function paneScrollback() {
  const a = paneById(activePaneKey());
  return a ? a.scrollback : undefined;
}
// Rows in the page on screen, the window that fetched it, and whether a bigger read has proved
// there is nothing behind it.
let paneRows = 0, paneShownLines = PANE_LINES_BASE, paneExhausted = false;
function acceptRead(rows) {
  const bigger = paneLines > paneShownLines;
  if (bigger && rows <= paneRows) {
    // An answer SHORTER than the page on screen is the clamp, not less history. herdr answers a
    // request larger than the history it keeps with the viewport alone -- pane w6:p99 returns 398
    // rows for --lines 400 and 38 rows for --lines 500, 800 or 1000 (measured 08:0x) -- so asking
    // for the ceiling made the page collapse to one screen and the shrink said "nothing older"
    // about a pane that had four hundred rows in it. Keep the page already on screen.
    paneLines = paneShownLines;
    paneExhausted = true;
    return false;
  }
  paneRows = rows;
  paneShownLines = paneLines;
  paneExhausted = false;
  return true;
}
// `scroll.max_offset_from_bottom` is NOT a depth signal, and gating on it hid the way back through
// a pane's history: every pane on this host reports 0, and one of them still answered a 400-line
// read with 399 rows (07:4x). The mirror's own comment above already recorded that the number is
// not even stable for one pane. So the button follows what a read could return, and only a read
// that returned nothing new declares the dead end.
function canLoadMore() {
  return !!activePane && paneLines < PANE_LINES_MAX && !paneExhausted;
}
// Following the live screen, as opposed to holding a page of scrollback the reader asked for.
// Only this mode auto-refreshes -- see mirrorTick.
let paneFollowing = true;
function refreshPane() {
  if (!ws || ws.readyState !== WebSocket.OPEN || !activePane) return;
  // Every read is `recent`, following or not. `visible` is the rendered grid and nothing else, so
  // following opened the mirror onto one screenful with no history behind it. Priming with a single
  // `recent` read would not have survived either: mirrorPatch reconciles the WHOLE buffer, so the
  // next 3s pass deletes every line the viewport no longer holds.
  //
  // And the per-pane rule this replaces -- `recent` wherever a ring exists -- was a distinction
  // without a difference. Measured on this host (herdr 0.8.2, all 35 live panes, ansi, `recent` 200
  // against `visible` at the pane's own height): all 9 agent panes report no ring, so the two come
  // back BYTE-IDENTICAL. The gap exists only on shell panes holding a ring (+1.4KB to +52KB), and
  // that ring is exactly the scrollback the reader opened the pane to see.
  //
  // Bounded by construction: a follow read is always PANE_LINES_BASE, because loadMore stops the
  // tick before paneLines can grow past it.
  const request = {
    type: 'read_pane',
    ...paneFields(activePaneKey()),
    lines: paneLines,
    format: 'ansi',
    source: 'recent',
  };
  // One extra CLI call on the relay -- one SSH round trip for a remote host -- so it is asked
  // once per terminal, not on the 3s mirror tick. A directory does not identify a shell pane;
  // "zsh" versus "vim" versus an hour-old build does.
  if (shellPane(activePaneKey()) && !paneProcess[activePaneKey()]) request.process = true;
  ws.send(JSON.stringify(request));
}
// Back to the live screen, and the only way back once the reader has paged into scrollback. The
// refresh button is this rather than a bare re-read, because in held mode a re-read would fetch
// the same page of history again -- a button that visibly does nothing.
function followPane() {
  paneFollowing = true;
  paneLines = PANE_LINES_BASE;
  paneShownLines = PANE_LINES_BASE;
  paneExhausted = false;
  refreshPane();
  renderMoreRow();
}
function loadMore() {
  if (!canLoadMore()) return;
  // A bigger read answers with a DIFFERENT content -- hundreds of lines arriving in FRONT of what
  // is on screen -- so it is the one update mirrorPatch cannot make non-destructively. It waits,
  // like the tick does, rather than collapsing the selection to the top of the output.
  if (selectionInside(document.getElementById('termContent'))) return;
  // Paging back stops the follow. Two reasons, and either alone is enough: the tick would replace
  // the page under the reader on its next pass, and until it did it would be re-fetching whatever
  // paneLines had grown to -- 125.7KB per tick at the 1000-line ceiling, 42KB/s down a tunnel, for
  // output the reader has already scrolled away from.
  paneFollowing = false;
  // Double the window per tap (400 -> 800 -> 1000), never straight to the ceiling: herdr answers a
  // request bigger than the history it keeps with ONE SCREEN of output, so the biggest request can
  // come back smaller than the page already on screen (`--lines 400` gives 398 rows on w6:p99,
  // `--lines 1000` gives 38). Doubling keeps each step's answer comparable with the page it is
  // growing; acceptRead() throws away a shorter one and stops there.
  paneLines = Math.min(PANE_LINES_MAX, paneLines * 2);
  refreshPane();
  renderMoreRow();
}

// The row above the output that answers "is there older output, and how do I get it". Before it,
// the clamp was a silent dead end: at 1000 rows no control and no message existed anywhere on the
// page (probed: zero buttons mentioning history, no note text), so a reader scrolling up could not
// tell "that is all there is" from "this app is stuck".
//
// The note is only shown once the reader has scrolled up -- that is the moment they are asking for
// history -- while the button is shown wherever a bigger read is still possible. It is a BUTTON
// and never a tick: a 1000-row read on an alt-screen agent pane is the relay's expensive path.
// What a pane that only ever answers with one screen really means: a full-screen app (pi, vim,
// less) draws on the alternate screen and those rows never enter the terminal's scrollback. The
// older text does exist -- in the agent's own transcript -- so the same scroller pages it in above
// the terminal rows instead of dead-ending. One scroller, no second page to switch to.
const OLDER_PAGE = 200;        // the relay's own DEFAULT_LIMIT; one tap per page
const OLDER_MAX_TURNS = 1000;  // five pages, then stop: bounded memory, nothing ever dropped
let older_ = { turns: [], total: 0, hasMore: false, loading: false, unavailable: null };

function resetOlder() {
  older_ = { turns: [], total: 0, hasMore: false, loading: false, unavailable: null };
  const box = document.getElementById('termOlder');
  if (box) box.remove();
}
// Where the older text is a conversation rather than terminal output.
//
// An agent pane is a full-screen app and herdr keeps no terminal scrollback for it (its own help:
// alternate-screen rows do not enter host scrollback) -- and asking anyway is not cheap, the harvest
// the relay runs to prove that costs ~31ms per line, so the reader waited seconds to be told there
// was nothing. Such a pane is offered its transcript straight away instead. A shell pane keeps
// paging its terminal ring, and only falls back here once a read has proved it holds one screen.
function olderOffered() {
  if (!activePane) return false;
  // A pane with an agent is a full-screen app, every time. A shell keeps its terminal ring, and only
  // reaches this fallback once a read has proved that ring is one screen (or absent).
  if (agentByKey(activePaneKey())) return true;
  return paneExhausted && paneRows <= ONE_SCREEN_ROWS;
}
function olderBox() {
  const el = document.getElementById('termContent');
  let box = document.getElementById('termOlder');
  if (!box) {
    box = document.createElement('div');
    box.className = 'term-older';
    box.id = 'termOlder';
    el.insertBefore(box, el.firstChild);
  }
  return box;
}
function loadOlderConversation() {
  if (!olderOffered() || older_.loading) return;
  if (older_.turns.length && (!older_.hasMore || older_.turns.length >= OLDER_MAX_TURNS)) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  older_.loading = true;
  renderOlder();
  ws.send(JSON.stringify({
    type: 'get_history', ...paneFields(activePaneKey()), limit: OLDER_PAGE, include_tools: true,
    for: 'older', ...(older_.turns.length ? { before: older_.turns[0].uuid } : {}),
  }));
}
function receiveOlder(msg) {
  older_.loading = false;
  older_.unavailable = msg.unavailable || null;
  older_.total = msg.total || 0;
  older_.hasMore = !!msg.has_more;
  const incoming = (msg.messages || []).filter(Boolean);
  const held = new Set(older_.turns.map(t => t.uuid));
  older_.turns = incoming.filter(t => !held.has(t.uuid)).concat(older_.turns);
  if (older_.turns.length > OLDER_MAX_TURNS) older_.turns = older_.turns.slice(0, OLDER_MAX_TURNS);
  renderOlder();
}
function renderOlder() {
  const el = document.getElementById('termContent');
  if (!el) return;
  const box = olderBox();
  // The block grows UPWARD, so hold the reader's place by the height it added -- the same anchoring
  // the history panel uses when it prepends a page.
  const height = el.scrollHeight, top = el.scrollTop;
  const frag = document.createDocumentFragment();
  const head = document.createElement('div');
  head.className = 'term-older-head';
  head.textContent = 'Older conversation · from the agent\'s transcript';
  frag.appendChild(head);
  if (older_.unavailable) {
    frag.appendChild(histEdge(HISTORY_UNAVAILABLE[older_.unavailable]
      || 'Conversation history is unavailable.'));
  } else if (older_.loading) {
    frag.appendChild(histEdge('Loading older…'));
  } else if (!older_.turns.length) {
    frag.appendChild(histEdge('No transcript was found for this pane.'));
  }
  // Oldest first, the newest of the block nearest the terminal rows -- so scrolling up runs
  // backwards through the conversation the same way the terminal itself runs backwards.
  older_.turns.forEach(turn => frag.appendChild(historyTurnNode(turn)));
  if (older_.turns.length >= OLDER_MAX_TURNS) frag.appendChild(histEdge('This is as far back as the page keeps.'));
  else if (older_.turns.length && !older_.hasMore && !older_.loading) {
    frag.appendChild(histEdge('Start of the conversation.'));
  }
  box.replaceChildren(frag);
  el.scrollTop = top + (el.scrollHeight - height);
}

const MORE_EXHAUSTED = 'Nothing older is kept.';
// A pane that answered with one screen is a full-screen app (pi, vim, less): herdr's documented
// behaviour is that alternate-screen rows never enter the terminal's scrollback. Those panes get a
// control that pages their transcript in instead of a message, so this line is only the threshold
// that tells the two cases apart.
const ONE_SCREEN_ROWS = 60;
function renderMoreRow() {
  const row = document.getElementById('termMore');
  if (!row) return;
  const more = !!activePane && canLoadMore();
  // Where the terminal has nothing older to give, the same control asks for the older conversation
  // instead: one button, and its label says which thing it fetches. An agent pane never has terminal
  // scrollback to page, so it gets the conversation even while a bigger read is still technically on
  // offer -- proving that offer empty costs seconds on the relay.
  const conversation = olderOffered();
  // Only a read that came back empty may say the history ends here. The old second message -- "this
  // pane keeps no scrollback", taken from a ring field that reads 0 on panes holding hundreds of
  // rows -- told the reader a lie and then hid the button that would have proved it.
  // A pane that has a transcript to offer says so with a button, not with this line.
  const note = !more && !conversation && activePane && userScrolledUp && paneExhausted
    ? MORE_EXHAUSTED : '';
  const btn = document.getElementById('termMoreBtn');
  btn.textContent = conversation ? 'Load older conversation' : 'Load older';
  btn.onclick = conversation ? loadOlderConversation : loadMore;
  btn.style.display = (more || conversation) ? '' : 'none';
  document.getElementById('termMoreNote').textContent = note;
  row.style.display = (more || conversation || note) ? '' : 'none';
}

// Every toggle in the session view says whether its panel is open through `aria-pressed`, and the
// CSS fills the chip off that attribute alone. One helper, so a new toggle cannot be added that
// looks pressed without being pressed.
function setPressed(id, on) {
  const el = document.getElementById(id);
  if (el) el.setAttribute('aria-pressed', String(!!on));
}

// Find in output
let searchMatches = [];
let searchIndex = 0;
let originalContent = '';

function toggleSearch() {
  const bar = document.getElementById('termSearch');
  const input = document.getElementById('searchInput');
  if (bar.style.display === 'none') {
    bar.style.display = 'flex';
    setPressed('searchBtn', true);
    // Through navClose, not by hiding the panel: history pushed a history entry, and dropping the
    // element without dropping the entry left the next Back press with nothing to close.
    if (document.getElementById('termHistory').style.display !== 'none') {
      navClose('history', hideHistory);
    }
    input.focus();
  } else {
    hideSearch();
  }
}

function hideSearch() {
  document.getElementById('termSearch').style.display = 'none';
  document.getElementById('searchInput').value = '';
  setPressed('searchBtn', false);
  clearSearch();
}

// The panel is absolutely positioned inside the terminal view and has to start below its header,
// which is 45px tall on a phone and taller on a desktop where the layout has more room.
function positionHistoryPanel() {
  const panel = document.getElementById('termHistory');
  const header = document.querySelector('.term-header');
  if (panel.style.display !== 'none' && header) panel.style.top = header.offsetHeight + 'px';
}

function toggleHistory() {
  const panel = document.getElementById('termHistory');
  if (panel.style.display !== 'none') { navClose('history', hideHistory); return; }
  panel.style.display = 'flex';
  setPressed('historyBtn', true);
  positionHistoryPanel();
  hideSearch(); // the two share the space under the header
  navPush('history', hideHistory);
  loadHistory();
}

function hideHistory() {
  document.getElementById('termHistory').style.display = 'none';
  setPressed('historyBtn', false);
}

// The conversation, read from the agent's own transcript rather than the terminal. The relay keeps
// the session reference server-side; all we ever send is the pane and a cursor it gave us.
const HISTORY_PAGE = 200;
// `tools: true` by default. A tool call is most of what an agent's turn actually consists of -- on
// the largest session here 674 of 794 turns were tool calls -- so a history that hides them reads
// as a conversation with holes in it. The cost is real and known: tool turns spend page slots and
// characters from the same budget as the prose, so a page reaches less far back. The Tools chip
// turns them off for exactly that case.
let history_ = { turns: [], total: 0, hasMore: false, fileTruncated: false,
                 tools: true, loading: false, unavailable: null };

function loadHistory(before) {
  if (!ws || ws.readyState !== WebSocket.OPEN || !activePane) return;
  if (history_.loading) return;
  if (!before) {
    history_ = { turns: [], total: 0, hasMore: false, fileTruncated: false,
                 tools: history_.tools, loading: true, unavailable: null };
    closeHistoryFind();
    document.getElementById('historyContent').innerHTML = '<div class="hist-edge">Loading…</div>';
  } else {
    history_.loading = true;
    renderHistory();
  }
  ws.send(JSON.stringify({
    type: 'get_history', ...paneFields(activePaneKey()), limit: HISTORY_PAGE,
    include_tools: history_.tools, ...(before ? { before } : {}),
  }));
}

function loadOlderHistory() {
  if (history_.loading || !history_.hasMore || !history_.turns.length) return;
  loadHistory(history_.turns[0].uuid);
}

// The filter opens IN PLACE of the conversation title, which is what keeps the header one row in
// both states. Closing it clears the needle: a filter that is hiding turns while its input is not
// on screen is a trap, and the panel would look like a conversation with pieces missing.
function toggleHistoryFind() {
  const input = document.getElementById('historyFind');
  const on = input.style.display === 'none';
  input.style.display = on ? '' : 'none';
  document.getElementById('historyTitle').style.display = on ? 'none' : '';
  setPressed('historyFindBtn', on);
  if (on) { input.focus(); return; }
  const had = !!input.value;
  closeHistoryFind();
  if (had) renderHistory();
}

// Back to the title, needle dropped. Also how a fresh page starts: a filter left over from the last
// conversation would hide most of the new one before it had drawn.
function closeHistoryFind() {
  const input = document.getElementById('historyFind');
  input.value = '';
  input.style.display = 'none';
  document.getElementById('historyTitle').style.display = '';
  setPressed('historyFindBtn', false);
}

function toggleHistoryTools() {
  history_.tools = !history_.tools;
  setPressed('historyToolsBtn', history_.tools);
  loadHistory();  // the server pages with tools filtered out, so the whole view has to be refetched
}

// Merge a page in. `before` pages arrive as the turns immediately older than what we have, so they
// go on the front; anything already held wins, in case a cursor was resolved loosely server-side.
function receiveHistory(msg) {
  const older = history_.turns.length > 0;
  history_.loading = false;
  history_.unavailable = msg.unavailable || null;
  history_.total = msg.total || 0;
  history_.hasMore = !!msg.has_more;
  history_.fileTruncated = !!msg.file_truncated;
  const incoming = (msg.messages || []).filter(Boolean);
  if (history_.unavailable) { history_.turns = []; }
  else if (older) {
    const held = new Set(history_.turns.map(t => t.uuid));
    history_.turns = incoming.filter(t => !held.has(t.uuid)).concat(history_.turns);
  } else {
    history_.turns = incoming;
  }
  const title = (msg.title || '').trim();
  document.getElementById('historyTitle').textContent = title || 'Conversation History';
  const el = document.getElementById('historyContent');
  // Anchor on content, not on offset: prepending older turns would otherwise yank the page out
  // from under the reader's thumb.
  const previousHeight = el.scrollHeight, previousTop = el.scrollTop;
  renderHistory();
  if (older) el.scrollTop = previousTop + (el.scrollHeight - previousHeight);
  else el.scrollTop = el.scrollHeight;  // newest turn is at the bottom
}

// Why the history panel is empty, in the user's terms. Each is an ordinary state, not an error.
const HISTORY_UNAVAILABLE = {
  'no-session': 'This pane names no agent session, so there is no transcript to read.',
  'no-log': 'No transcript file was found for this pane\'s session yet.',
  'unsupported': 'This relay cannot read this agent\'s transcript format yet.',
  'disabled': 'Transcript history is switched off on this relay.',
  'error': 'Could not read the transcript. Pull back and try again.',
};

const HISTORY_ROLE_CLASS = { user: 'msg-user', assistant: 'msg-assistant' };

// A tool call the relay could turn into a diff opens on tap. Kept by turn uuid rather than in the
// DOM, because typing in the filter re-renders the whole list on every keystroke and an open diff
// snapping shut under you is worse than the state it saves.
const historyOpen = new Set();

function historyToolNode(turn) {
  const row = document.createElement(turn.diff ? 'details' : 'div');
  row.className = 'msg tool' + (turn.error ? ' failed' : '');
  const head = document.createElement(turn.diff ? 'summary' : 'div');
  head.className = 'tool-head';
  const name = document.createElement('span');
  name.className = 'tool-name';
  name.textContent = turn.tool || 'tool';
  head.appendChild(name);
  const target = document.createElement('span');
  target.className = 'tool-target';
  const full = turn.target || turn.text || '';
  // Verbatim -- this is a path or a shell command, and markdown would eat the asterisks in a
  // glob. Paths are shortened here rather than by `direction: rtl`, which does keep the
  // interesting end visible but reorders the punctuation at both ends of a path or a quoted
  // command. The whole value stays in the tooltip.
  target.textContent = shortenPath(full);
  if (target.textContent !== full) target.title = full;
  head.appendChild(target);
  if (turn.error && turn.result) {
    const why = document.createElement('span');
    why.className = 'tool-error';
    why.textContent = turn.result;
    head.appendChild(why);
  }
  if (turn.diff) {
    const stat = document.createElement('span');
    stat.className = 'tool-stat';
    // The counts are the whole change; the body below may be only its head (see diff_clipped).
    const added = document.createElement('span');
    added.className = 'stat-add'; added.textContent = `+${turn.added || 0}`;
    const removed = document.createElement('span');
    removed.className = 'stat-del'; removed.textContent = `\u2212${turn.removed || 0}`;
    stat.append(added, removed);
    head.appendChild(stat);
  }
  row.appendChild(head);
  if (turn.diff) {
    row.open = historyOpen.has(turn.uuid);
    row.addEventListener('toggle', () => {
      if (row.open) historyOpen.add(turn.uuid); else historyOpen.delete(turn.uuid);
    });
    row.appendChild(diffFragment(turn.diff));
    if (turn.diff_clipped) {
      const edge = document.createElement('div');
      edge.className = 'diff-edge';
      edge.textContent = `showing the first ${turn.diff.split('\n').length} lines`;
      row.appendChild(edge);
    }
  }
  return row;
}

// The last few segments of a path, which is the part that identifies the file. Anything without
// a separator (a shell command, a search pattern) is left alone for CSS to ellipsize.
function shortenPath(text) {
  if (!text.includes('/') || text.includes(' ')) return text;
  const parts = text.split('/').filter(Boolean);
  return parts.length > 3 ? '…/' + parts.slice(-3).join('/') : text;
}

const HISTORY_ROLE_LABEL = { user: 'you', assistant: 'agent', note: 'note' };

/** A turn's time, in the reader's own zone.
 *
 *  Claude writes every transcript timestamp in UTC -- all 4,450 sampled rows on this machine end in
 *  `Z` -- and this used to be `ts.slice(11, 16)`, five characters lifted straight out of that
 *  string. So a turn made at 17:08 in UTC+8 was stamped 09:08, silently, and only for a reader
 *  whose zone was not UTC.
 *
 *  The date rides along when the turn is not from today, because paging back is the whole point of
 *  the panel and `09:08` alone cannot say which day it belongs to. A string the platform will not
 *  parse falls back to the old slice: wrong by an offset still beats blank. */
function turnStamp(ts) {
  if (!ts) return null;
  const at = new Date(ts);
  const stamp = document.createElement('span');
  stamp.className = 'msg-time';
  if (isNaN(at.getTime())) {
    // Not a date this platform knows. The old five characters are still the best guess, and an
    // empty one means the string had nothing there at all -- no span rather than a blank one.
    const raw = String(ts).slice(11, 16);
    if (!raw) return null;
    stamp.textContent = raw;
    return stamp;
  }
  const time = at.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
  const sameDay = at.toDateString() === new Date().toDateString();
  stamp.textContent = sameDay ? time
    : `${at.toLocaleDateString([], {month: 'numeric', day: 'numeric'})} ${time}`;
  // The full local date and time, for the one case the short form cannot answer.
  stamp.title = at.toLocaleString();
  return stamp;
}

function historyTurnNode(turn) {
  const role = turn.role || 'note';
  if (role === 'tool') return historyToolNode(turn);
  const block = document.createElement('div');
  block.className = `msg ${role}`;
  const head = document.createElement('div');
  head.className = `msg-role ${HISTORY_ROLE_CLASS[role] || ''}`;
  head.textContent = HISTORY_ROLE_LABEL[role] || role;
  const stamp = turnStamp(turn.ts);
  if (stamp) head.appendChild(stamp);
  block.appendChild(head);
  const body = document.createElement('div');
  body.className = 'msg-text';
  // Agent prose is markdown, and so is much of what a person pastes into the composer. The
  // renderer builds nodes, so nothing in a transcript can become markup on the way through.
  body.appendChild(mdFragment(turn.text || ''));
  if (turn.truncated) {
    const clip = document.createElement('span');
    clip.className = 'msg-clip';
    clip.textContent = ' …clipped';
    body.appendChild(clip);
  }
  block.appendChild(body);
  return block;
}

function renderHistory() {
  const el = document.getElementById('historyContent');
  const count = document.getElementById('historyCount');
  if (history_.unavailable) {
    const copy = HISTORY_UNAVAILABLE[history_.unavailable] || 'Conversation history is unavailable.';
    el.innerHTML = `<div class="hist-edge">${escapeHtml(copy)}</div>`;
    count.textContent = '';
    return;
  }
  const needle = document.getElementById('historyFind').value.trim().toLowerCase();
  const shown = needle
    ? history_.turns.filter(t => (t.text || '').toLowerCase().includes(needle))
    : history_.turns;
  // Say what the filter covers: turns not yet paged in are not searched, and pretending otherwise
  // would read as "no matches in this conversation".
  count.textContent = needle
    ? `${shown.length} in ${history_.turns.length} loaded`
    : (history_.total ? `${history_.turns.length} of ${history_.total}` : '');
  if (!history_.turns.length) {
    el.innerHTML = '<div class="hist-edge">This conversation has no turns yet.</div>';
    return;
  }
  const out = document.createDocumentFragment();
  if (history_.loading) out.appendChild(histEdge('Loading older…'));
  else if (history_.hasMore) {
    const more = document.createElement('button');
    more.className = 'hist-more';
    more.textContent = 'Load older turns';
    more.addEventListener('click', loadOlderHistory);
    out.appendChild(more);
  }
  else if (history_.fileTruncated) out.appendChild(histEdge('Older turns were not fetched from this host.'));
  else out.appendChild(histEdge('Start of the conversation.'));
  if (shown.length) shown.forEach(turn => out.appendChild(historyTurnNode(turn)));
  else out.appendChild(histEdge('No loaded turn matches that.'));
  el.replaceChildren(out);
}

function histEdge(text) {
  const edge = document.createElement('div');
  edge.className = 'hist-edge';
  edge.textContent = text;
  return edge;
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// For attribute values, which escapeHtml is not safe for: textContent leaves quotes alone, so a
// name carrying one closes the attribute early. Names are herdr's, and herdr's are the operator's
// -- a tab or agent can be renamed to anything from this very UI.
function escapeAttr(text) {
  return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function doSearch() {
  const query = document.getElementById('searchInput').value.toLowerCase();
  const el = document.getElementById('termContent');
  const countEl = document.getElementById('searchCount');
  
  // Restore original content first
  if (!originalContent) originalContent = el.innerHTML;
  el.innerHTML = originalContent;
  // Written behind mirrorPatch's back, so its record of what the DOM says is void: the next tick
  // reconciles against the live text instead of trusting a string that predates the marks.
  el.__mirror = null;
  
  if (!query || query.length < 2) {
    countEl.textContent = '';
    searchMatches = [];
    return;
  }
  
  // Find and highlight matches
  const text = el.textContent;
  const regex = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  let match;
  searchMatches = [];
  
  while ((match = regex.exec(text)) !== null) {
    searchMatches.push(match.index);
  }
  
  if (searchMatches.length === 0) {
    countEl.textContent = '0/0';
    return;
  }
  
  // Highlight all matches in HTML
  let html = originalContent;
  const tempDiv = document.createElement('div');
  tempDiv.innerHTML = html;
  const walker = document.createTreeWalker(tempDiv, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  
  let matchIdx = 0;
  textNodes.forEach(node => {
    const nodeText = node.textContent;
    const parts = nodeText.split(regex);
    if (parts.length > 1) {
      const frag = document.createDocumentFragment();
      const matches = nodeText.match(regex) || [];
      parts.forEach((part, i) => {
        frag.appendChild(document.createTextNode(part));
        if (matches[i]) {
          const mark = document.createElement('mark');
          mark.className = matchIdx === searchIndex ? 'search-current' : 'search-highlight';
          mark.textContent = matches[i];
          mark.dataset.matchIndex = matchIdx++;
          frag.appendChild(mark);
        }
      });
      node.parentNode.replaceChild(frag, node);
    }
  });
  
  el.innerHTML = tempDiv.innerHTML;
  searchIndex = 0;
  countEl.textContent = `1/${searchMatches.length}`;
  scrollToMatch();
}

function searchNav(dir) {
  if (!searchMatches.length) return;
  searchIndex = (searchIndex + dir + searchMatches.length) % searchMatches.length;
  document.getElementById('searchCount').textContent = `${searchIndex + 1}/${searchMatches.length}`;
  
  // Update highlight classes
  document.querySelectorAll('.search-highlight, .search-current').forEach((el, i) => {
    el.className = i === searchIndex ? 'search-current' : 'search-highlight';
  });
  scrollToMatch();
}

function scrollToMatch() {
  const current = document.querySelector('.search-current');
  if (current) current.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function clearSearch() {
  const el = document.getElementById('termContent');
  if (originalContent) {
    el.innerHTML = originalContent;
    el.__mirror = null;
    originalContent = '';
  }
  searchMatches = [];
  searchIndex = 0;
  document.getElementById('searchCount').textContent = '';
}

// Long-press context menu
let longPressTimer = null;
let contextTarget = null;

function showContextMenu(e, type, id, name) {
  e.preventDefault();
  const menu = document.getElementById('contextMenu');
  const items = document.getElementById('contextMenuItems');
  contextTarget = { type, id, name };
  
  // Focus first on every kind: it is the one action that answers "take me to it", and it is what
  // the relay can do for a space that holds no agent at all.
  const focusItemHtml = `
      <div class="ctx-item" onclick="focusItem()">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>
        Focus in herdr
      </div>`;
  let html = '';
  if (type === 'tab') {
    html = `${focusItemHtml}
      <div class="ctx-item" onclick="renameItem()">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
        Rename Tab
      </div>
      <div class="ctx-item danger" onclick="closeItem()">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg>
        Close Tab
      </div>
    `;
  } else if (type === 'workspace') {
    html = focusItemHtml;
  } else if (type === 'agent') {
    html = `${focusItemHtml}
      <div class="ctx-item" onclick="renameItem()">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
        Rename Agent
      </div>
      <div class="ctx-item" onclick="interruptAgent()">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>
        Interrupt (Esc)
      </div>
    `;
  }
  items.innerHTML = html;
  
  // Position menu
  const x = Math.min(e.clientX || e.touches?.[0]?.clientX || 100, window.innerWidth - 180);
  const y = Math.min(e.clientY || e.touches?.[0]?.clientY || 100, window.innerHeight - 120);
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  menu.style.display = 'block';
  navPush('ctxmenu', hideMenu);
  
  if (window.cue) cue('tick');
}

function hideContextMenu() { navClose('ctxmenu', hideMenu); }

function hideMenu() {
  document.getElementById('contextMenu').style.display = 'none';
  contextTarget = null;
}

function renameItem() {
  if (!contextTarget) return;
  const newName = prompt(`Rename ${contextTarget.type}:`, contextTarget.name || '');
  if (newName && ws) {
    if (contextTarget.type === 'tab') {
      const {host, id} = splitKey(contextTarget.id);
      ws.send(JSON.stringify({ type: 'rename_tab', tab_id: id, host, label: newName }));
    } else if (contextTarget.type === 'agent') {
      // `herdr agent rename`, which sets the label every client shows. The old path typed
      // `/rename <name>` into the pane, and claude has no such command -- it landed in the
      // composer as literal text for the operator to clear by hand.
      ws.send(JSON.stringify({ type: 'rename_agent', ...paneFields(contextTarget.id), label: newName }));
    }
    if (window.cue) cue('success');
  }
  hideContextMenu();
}

function closeItem() {
  if (!contextTarget || contextTarget.type !== 'tab') return;
  if (confirm(`Close tab "${contextTarget.name || contextTarget.id}"?`)) {
    const {host, id} = splitKey(contextTarget.id);
    if (ws) ws.send(JSON.stringify({ type: 'close_tab', tab_id: id, host }));
    if (window.cue) cue('droplet');
  }
  hideContextMenu();
}

function interruptAgent() {
  if (!contextTarget || contextTarget.type !== 'agent') return;
  if (ws) ws.send(JSON.stringify({ type: 'send_keys', ...paneFields(contextTarget.id), keys: ['Escape'] }));
  if (window.cue) cue('toggle');
  hideContextMenu();
}

// Close context menu on click outside
document.addEventListener('click', (e) => {
  if (!e.target.closest('#contextMenu')) hideContextMenu();
});

// Long press handler for touch
function setupLongPress(el, type, id, name) {
  el.addEventListener('touchstart', (e) => {
    longPressTimer = setTimeout(() => showContextMenu(e, type, id, name), 500);
  }, { passive: true });
  el.addEventListener('touchend', () => clearTimeout(longPressTimer));
  el.addEventListener('touchmove', () => clearTimeout(longPressTimer));
  // Right-click for desktop
  el.addEventListener('contextmenu', (e) => showContextMenu(e, type, id, name));
}

function sendText() {
  if(imeComposing)return;
  const i=document.getElementById('termInput');
  // A textarea holds newlines the single-line input stripped for free, and every relay message
  // this app sends is one line of text -- so fold them into spaces on the way out.
  const text=i.value.replace(/\s*[\r\n]+\s*/g,' ');
  if(!text||!activePane)return;
  // send() on a socket that is not OPEN is dropped without a word, and a phone's socket is
  // closed every time the page sleeps -- so keep the text rather than clearing it into nothing.
  if(!ws||ws.readyState!==WebSocket.OPEN){showSendError('Not connected. Your text is still here.');return;}
  hideSendError();
  // The pane these words were aimed at, as host|pane_id, so a refusal that arrives after a switch
  // is recognised as one for another pane and does not put them back in the wrong box.
  lastSent={pane:activePaneKey(),text};
  const agent=agentByKey(activePaneKey());
  if (!agent && shellPane(activePaneKey())) {
    // One message rather than send_text + Enter: the relay runs both halves and audits it as
    // respond_shell, which is the line that says a command was run rather than text typed.
    ws.send(JSON.stringify({type:'respond',...paneFields(activePaneKey()),text}));
    i.value=''; collapseComposer();
    setTimeout(refreshPane,400);
    return;
  }
  if(agent&&agent.status==='blocked') {
    ws.send(JSON.stringify({type:'respond',...paneFields(activePaneKey()),prompt_id:agent.prompt_id,text}));
  } else {
    ws.send(JSON.stringify({type:'send_text',...paneFields(activePaneKey()),text}));
    ws.send(JSON.stringify({type:'send_keys',...paneFields(activePaneKey()),keys:['Enter']}));
  }
  i.value=''; collapseComposer(); setTimeout(refreshPane,500);
}
// A one-line notice above the input for text that did not reach the pane. Cleared by typing,
// by the next send, and by switching panes.
function showSendError(message){
  if(window.cue)cue('error');
  const el=document.getElementById('sendError');
  el.classList.add('qa-error');
  el.textContent='\u26a0 '+message;
  el.hidden=false;
}
function hideSendError(){document.getElementById('sendError').hidden=true;}
// The relay refused or failed the text the box last sent: put it back, unless the reader has
// already started typing something else, and say why.
function restoreUnsentText(msg){
  if(!lastSent||activePaneKey()!==lastSent.pane
     ||paneKey(msg.host,msg.pane_id)!==lastSent.pane)return;
  const i=document.getElementById('termInput');
  if(!i.value)i.value=lastSent.text;
  lastSent=null;
  showSendError(/detected question/.test(msg.message||'')
    ? 'The agent is showing a menu this app cannot read. Answer it with the keys, then send again.'
    : 'Not delivered: '+(msg.message||'unknown error')+'. Your text is back in the box.');
}
function sendKey(k){if(!ws||!activePane)return;ws.send(JSON.stringify({type:'send_keys',...paneFields(activePaneKey()),keys:[k]}));setTimeout(refreshPane,300);}
function sendKeys(k){if(!ws||!activePane)return;ws.send(JSON.stringify({type:'send_keys',...paneFields(activePaneKey()),keys:k}));setTimeout(refreshPane,300);}

