'use strict';

const resultDiscipline = row => row.discipline || 'SBD';
const isUnplacedResult = row => row.status === 'DNF' || row.status === 'OVERWEIGHT' || row.status === 'NS';

function recordPlaces(row) {
  if (row.class_places?.length) return row.class_places;
  if (row.registration_divisions?.length) return row.registration_divisions.map(division => ({division, place: null}));
  return [{division: row.division || row.age_division, place: row.class_place}];
}

function rankingWeightClass(gender, weightClass, singleMeet = false) {
  if (gender === 'F' && weightClass === '72') return '76';
  if (!singleMeet && gender === 'F' && weightClass === '43') return '47';
  if (!singleMeet && gender === 'M' && weightClass === '53') return '59';
  return weightClass;
}

function matchesFilters(row, filters) {
  const gl = filters.sort === 'gl';
  return resultDiscipline(row) === (filters.discipline || 'SBD') &&
    (!filters.years?.length || filters.years.includes(row.year)) &&
    (!filters.genders.length || filters.genders.includes(row.gender)) &&
    (!filters.divisions?.length || recordPlaces(row).some(place => filters.divisions.includes(place.division))) &&
    (!filters.meetTypes?.length || filters.meetTypes.includes(row.meet_type)) &&
    (gl || !filters.classes.length || filters.classes.includes(row.weight_class));
}

function numericClass(weightClass) {
  if (!weightClass) return Infinity;
  return parseFloat(weightClass) + (weightClass.endsWith('+') ? 0.5 : 0);
}

const singleLifts = ['squat', 'bench', 'deadlift'];
const classSortByMetric = Object.freeze({total: 'total', squat: 'classSquat', bench: 'classBench', deadlift: 'classDeadlift'});
const metricByClassSort = new Map(Object.entries(classSortByMetric).map(([metric, sort]) => [sort, metric]));

function isClassSort(sort) {
  return metricByClassSort.has(sort);
}

function rankingMetric(sort) {
  return metricByClassSort.get(sort) || (sort === 'gl' || singleLifts.includes(sort) ? sort : 'total');
}

function bestPerformance(a, b, metric) {
  if (isUnplacedResult(a) || isUnplacedResult(b)) {
    if (isUnplacedResult(a) !== isUnplacedResult(b)) return isUnplacedResult(a) ? 1 : -1;
    return String(b.meet_date).localeCompare(String(a.meet_date));
  }
  const gl = (b.gl ?? -Infinity) - (a.gl ?? -Infinity);
  const weight = (a.bodyweight ?? Infinity) - (b.bodyweight ?? Infinity);
  if (metric === 'gl') return gl || (b.total ?? b.bench) - (a.total ?? a.bench) || weight;
  if (singleLifts.includes(metric)) return (b[metric] ?? -Infinity) - (a[metric] ?? -Infinity) || weight || b.total - a.total || gl;
  return b.total - a.total || weight || gl;
}

function displayOrder(a, b, metric) {
  if (isUnplacedResult(a) || isUnplacedResult(b)) {
    if (isUnplacedResult(a) !== isUnplacedResult(b)) return isUnplacedResult(a) ? 1 : -1;
    return a.name_sort.localeCompare(b.name_sort);
  }
  const score = (b[metric] ?? -Infinity) - (a[metric] ?? -Infinity);
  if (score) return score;
  const weight = (a.bodyweight ?? Infinity) - (b.bodyweight ?? Infinity);
  if (metric !== 'gl' && weight) return weight;
  if (a.name_sort === b.name_sort) return 0;
  return a.name_sort < b.name_sort ? -1 : 1;
}

function assignRanks(records, metric, assign) {
  const sorted = [...records].sort((a, b) => displayOrder(a, b, metric));
  const totalsWithoutWeighIn = metric === 'total'
    ? new Set(sorted.filter(row => !isUnplacedResult(row) && row.bodyweight == null).map(row => row.total)) : null;
  let rank = 0;
  sorted.forEach((row, index) => {
    if (isUnplacedResult(row) || row[metric] == null) {
      assign(row, null);
      return;
    }
    const previous = sorted[index - 1];
    const tied = previous && row[metric] === previous[metric] && (metric === 'gl' ||
      (row.bodyweight ?? null) === (previous.bodyweight ?? null) ||
      (metric === 'total' && totalsWithoutWeighIn.has(row.total)));
    if (!tied) rank = index + 1;
    assign(row, rank);
  });
}

function rankResults(records, filters, singleMeet = false) {
  const sort = filters.discipline === 'B' && filters.sort !== 'gl' ? 'classBench' : filters.sort;
  const metric = rankingMetric(sort);
  const byClass = isClassSort(sort);
  const groups = new Map();
  for (const row of records) {
    if (!matchesFilters(row, filters)) continue;
    const weightClass = byClass ? row.weight_class : null;
    const groupKey = `${row.gender}/${weightClass || ''}`;
    if (!groups.has(groupKey)) groups.set(groupKey, {gender: row.gender, weightClass, athletes: new Map()});
    const athletes = groups.get(groupKey).athletes;
    const key = singleMeet ? row.record_id : row.athlete_id;
    const previous = athletes.get(key);
    if (!previous || bestPerformance(row, previous, metric) < 0) athletes.set(key, row);
  }
  const ordered = [...groups.values()].sort((a, b) => {
    if (a.gender !== b.gender) return a.gender === 'M' ? -1 : 1;
    return numericClass(a.weightClass) - numericClass(b.weightClass) || 0;
  });
  return ordered.map(({gender, weightClass, athletes}) => {
    const rows = [];
    assignRanks(athletes.values(), metric, (row, rank) => {
      const place = byClass && !weightClass ? null : rank;
      rows.push(row.rowIndex === undefined ? {...row, rank: place} : Object.assign(Object.create(row), {rank: place}));
    });
    return {gender, weightClass, rows};
  });
}

function liftPlacings(records, metric) {
  metric = rankingMetric(metric);
  const places = new Map();
  if (!singleLifts.includes(metric)) return places;
  const groups = new Map();
  for (const row of records) {
    if (isUnplacedResult(row)) continue;
    const registrations = row.class_places?.length ? row.class_places
      : [{division: row.division || row.age_division, place: row.class_place}];
    const entries = [];
    places.set(row.record_id, entries);
    for (const registration of registrations) {
      const entry = {division: registration.division, place: null};
      entries.push(entry);
      if (row.place_basis === 'guest' || !entry.division || !(Number(registration.place) > 0)) continue;
      const actualClass = row.placement_weight_class || row.weight_class;
      const key = JSON.stringify([row.meet_id, resultDiscipline(row), row.gender, actualClass, entry.division]);
      if (!groups.has(key)) groups.set(key, new Map());
      groups.get(key).set(row, entry);
    }
  }
  for (const members of groups.values()) {
    assignRanks(members.keys(), metric, (row, rank) => { members.get(row).place = rank; });
  }
  return places;
}

globalThis.rankResults = rankResults;
globalThis.classSortByMetric = classSortByMetric;
globalThis.isClassSort = isClassSort;
globalThis.rankingMetric = rankingMetric;
globalThis.liftPlacings = liftPlacings;

(() => {
  'use strict';

  // Only entries created by the router can have a known in-site predecessor.
  const previousPath = 'ipfcnPreviousPath';
  const canGoBack = () => history.state?.[previousPath] === location.pathname;
  window.IPFcnNavigation = Object.freeze({
    pushState(state, title, ...url) {
      const destination = new URL(url[0] ?? location.href, location.href);
      const internal = destination.origin === location.origin && destination.pathname === location.pathname;
      history.pushState(internal ? {...state, [previousPath]: location.pathname} : state, title, ...url);
    },
    replaceState(state, title, ...url) {
      history.replaceState(canGoBack() ? {...state, [previousPath]: location.pathname} : state, title, ...url);
    }
  });

  function backWithinSite() {
    if (canGoBack()) {
      history.back();
      return true;
    }
    // A shared URL can be the first entry in this tab. Use its in-site parent.
    const view = document.body.dataset.view;
    if (view === 'meet' || view === 'athlete') {
      document.getElementById(view === 'meet' ? 'meet-back' : 'back-to-rankings').click();
      return true;
    }
    if (view === 'records') {
      const url = new URL(location.href);
      url.hash = new URLSearchParams(url.hash.slice(1)).get('discipline') === 'B' ? 'discipline=B' : '#';
      location.replace(url.href);
      return true;
    }
    return false;
  }

  const controls = 'a, button, label, input, textarea, select, summary, form, [contenteditable]:not([contenteditable="false"]), [role="slider"], [role="listbox"]';
  const overlays = 'dialog[open], [aria-modal="true"], details.filter[open], #athlete-matches:not([hidden]), #meet-athlete-matches:not([hidden])';
  const visible = node => node.getClientRects().length > 0;
  let swipe = null;
  function horizontalScroller(target) {
    for (let node = target; node && node !== document.body; node = node.parentElement) {
      if (node.scrollWidth > node.clientWidth + 1 && /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowX)) return true;
    }
    return false;
  }
  function blocked(target) {
    return target.closest(controls) || horizontalScroller(target) ||
      [...document.querySelectorAll(overlays)].some(visible) ||
      document.activeElement?.matches('input:not([type=checkbox]):not([type=radio]), textarea, [contenteditable="true"]') ||
      window.getSelection()?.isCollapsed === false;
  }
  document.addEventListener('touchstart', event => {
    swipe = null;
    if (event.defaultPrevented || event.touches.length !== 1 || !(event.target instanceof Element)) return;
    const finger = event.touches[0];
    // Screen edges belong to the operating system and to Safari's own history gestures.
    const edge = Math.min(34, Math.max(24, innerWidth * .06));
    if (finger.clientX <= edge || finger.clientX >= innerWidth - edge || blocked(event.target)) return;
    swipe = {id: finger.identifier, x: finger.clientX, y: finger.clientY, scroll: window.scrollY,
      url: location.href, started: performance.now()};
  }, {passive: true});
  document.addEventListener('touchmove', event => {
    if (!swipe) return;
    const finger = event.touches[0];
    if (event.touches.length !== 1 || finger.identifier !== swipe.id) { swipe = null; return; }
    const dx = swipe.x - finger.clientX, dy = Math.abs(finger.clientY - swipe.y);
    if (dx < -22 || (dy > 22 && dy > dx) || Math.abs(window.scrollY - swipe.scroll) > 8) swipe = null;
  }, {passive: true});
  document.addEventListener('touchcancel', () => { swipe = null; }, {passive: true});
  document.addEventListener('touchend', event => {
    const start = swipe;
    swipe = null;
    if (!start || event.defaultPrevented || event.touches.length || location.href !== start.url ||
        performance.now() - start.started > 1100 || Math.abs(window.scrollY - start.scroll) > 8) return;
    const finger = event.changedTouches[0];
    if (!finger || finger.identifier !== start.id) return;
    const dx = start.x - finger.clientX, dy = Math.abs(finger.clientY - start.y);
    const minimum = Math.max(75, Math.min(125, innerWidth * .23));
    if (dx >= minimum && dy <= Math.min(55, dx * .36) && backWithinSite() && event.cancelable) event.preventDefault();
  }, {passive: false});
})();

'use strict';

(async () => {
  const root = document.documentElement;
  const languageSelect = document.getElementById('language-select');
  let language = root.lang === 'en' ? 'en' : 'zh';
  const tr = (zh, en) => language === 'en' ? en : zh;
  const catalog = window.IPFcnCatalog;
  const store = window.IPFcnData;
  const byMeet = store.meets;
  const meetTitle = (row, locale = language) => locale === 'en' ? row.meet_name_en || row.meet_name : row.meet_name;
  const meetVenue = meet => tr(meet.location, meet.location_en) || '';
  function meetPeriod(meet) {
    const start = meet.meet_start || meet.meet_date || String(meet.year);
    const end = meet.meet_end || start;
    const dates = meet.date_precision === 'year' ? meet.year + tr('年', '') :
      start === end ? start : start + tr(' 至 ', ' – ') + end;
    return tr('赛期 ', 'Meet dates · ') + dates;
  }
  const athleteName = (row, locale = language) => locale === 'en' ? row.name_en || row.name : row.name;
  const athleteNotes = new Map();
  const hasText = value => typeof value === 'string' && value.trim().length > 0;
  function validNoteSource(source) {
    if (!source || ![source.zh, source.en, source.url].every(hasText)) return false;
    if (/^#meet=[^\s]+$/.test(source.url)) return true;
    try { return new URL(source.url).protocol === 'https:'; } catch { return false; }
  }
  for (const [key, note] of Object.entries(catalog.athleteNotes || {})) {
    if (!note || ![note.zh, note.en, note.name, note.name_en].every(hasText) || !Array.isArray(note.sources)) continue;
    const sources = note.sources.filter(validNoteSource);
    if (note.sources.length && !sources.length) continue;
    const details = Array.isArray(note.details) ? note.details.filter(p => p && hasText(p.zh) && hasText(p.en)) : [];
    athleteNotes.set(key, {...note, sources, details, hasDetails: Boolean(details.length || sources.length),
      descriptionId: 'athlete-note-' + athleteNotes.size});
  }
  function withAthleteNote(row, node) {
    return notedName(athleteKey(row), node);
  }
  function notedName(key, node) {
    const note = athleteNotes.get(key);
    if (!note) return node;
    const pair = element('span', undefined, 'athlete-note-pair');
    const name = node.nodeType === Node.TEXT_NODE ? element('span', node.textContent) : node;
    name.classList.add('athlete-note-name');
    if (note.emphasizeName === true) name.classList.add('athlete-note-emphasized');
    const button = element('button', '!', 'athlete-note-marker');
    button.type = 'button';
    button.dataset.athleteNote = key;
    button.setAttribute('aria-label', tr(note.name + '的资料说明', 'Source note for ' + note.name_en));
    button.setAttribute('aria-describedby', note.descriptionId);
    if (note.hasDetails) {
      button.setAttribute('aria-haspopup', 'dialog');
      button.setAttribute('aria-controls', 'athlete-note-dialog');
    }
    pair.append(name, button);
    return pair;
  }
  function noteSourceLink(source) {
    const link = element('a', tr(source.zh, source.en));
    link.href = source.url;
    return link;
  }
  function renderAthleteNotes() {
    const notes = document.getElementById('athlete-source-notes');
    if (!notes) return;
    const rows = document.createDocumentFragment();
    for (const [key, note] of athleteNotes) {
      const item = element('li');
      const name = element('span', tr(note.name, note.name_en));
      const separator = element('span', ' · ');
      separator.setAttribute('aria-hidden', 'true');
      item.append(note.emphasizeName === true ? notedName(key, name) : name, separator);
      const description = element('span', tr(note.zh, note.en));
      description.id = note.descriptionId;
      if (!note.details.length) {
        for (const source of note.sources) description.append(document.createTextNode(' '), noteSourceLink(source));
      }
      item.append(description);
      rows.append(item);
    }
    notes.replaceChildren(rows);
    notes.hidden = !athleteNotes.size;
  }
  function bindAthleteNotePopup() {
    const popup = element('div', undefined, 'athlete-note-popup');
    popup.hidden = true;
    popup.setAttribute('role', 'tooltip');
    document.body.append(popup);
    const dialog = document.getElementById('athlete-note-dialog');
    const dialogBody = document.getElementById('athlete-note-body');
    function showDetails(note) {
      close();
      document.getElementById('athlete-note-title').textContent = tr(note.name + '的资料说明', 'Source note for ' + note.name_en);
      dialogBody.replaceChildren(...[note, ...note.details].map(p => element('p', tr(p.zh, p.en))));
      if (note.sources.length) {
        const sources = element('ul');
        for (const source of note.sources) {
          const item = element('li');
          item.append(noteSourceLink(source));
          sources.append(item);
        }
        dialogBody.append(element('h3', tr('来源', 'Sources')), sources);
      }
      dialogBody.scrollTop = 0;
      dialog.showModal();
    }
    dialog.querySelector('button').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', event => {
      if (event.target === dialog || event.target.closest('a')) dialog.close();
    });
    let anchor = null, leaveTimer;
    function close() {
      clearTimeout(leaveTimer);
      anchor = null;
      popup.hidden = true;
    }
    function place() {
      if (!anchor) return;
      const bounds = anchor.getBoundingClientRect();
      if (!anchor.isConnected || !bounds.width || bounds.bottom <= 0 || bounds.top >= innerHeight) {
        close(); return;
      }
      const box = popup.getBoundingClientRect();
      const below = bounds.bottom + 5;
      const top = below + box.height <= innerHeight - 6 ? below : Math.max(6, bounds.top - box.height - 5);
      popup.style.top = top + 'px';
      popup.style.left = Math.max(6, Math.min(bounds.left, innerWidth - box.width - 6)) + 'px';
    }
    function open(button) {
      clearTimeout(leaveTimer);
      if (button === anchor || dialog.open) return;
      const note = athleteNotes.get(button.dataset.athleteNote);
      if (!note) return;
      anchor = button;
      popup.textContent = tr(note.zh, note.en);
      popup.hidden = false;
      place();
    }
    const marker = node => node instanceof Element && node.closest('.athlete-note-marker');
    function activeArea(node) { return node && (anchor?.contains(node) || popup.contains(node)); }
    document.addEventListener('pointerover', event => {
      const button = marker(event.target);
      if (button) open(button);
      else if (popup.contains(event.target)) clearTimeout(leaveTimer);
    });
    document.addEventListener('pointerout', event => {
      if (event.pointerType === 'touch') return;
      if (activeArea(event.target) && !activeArea(event.relatedTarget)) {
        leaveTimer = setTimeout(() => { if (document.activeElement !== anchor) close(); }, 130);
      }
    });
    document.addEventListener('pointerdown', event => {
      if (!activeArea(event.target)) close();
    }, true);
    document.addEventListener('click', event => {
      const button = marker(event.target);
      if (button) {
        const note = athleteNotes.get(button.dataset.athleteNote);
        if (note?.hasDetails) showDetails(note);
        else open(button);
      } else if (!activeArea(event.target)) close();
    });
    document.addEventListener('focusin', event => {
      const button = marker(event.target);
      if (button) open(button);
      else close();
    });
    document.addEventListener('touchmove', event => {
      const touch = event.touches[0];
      if (!touch) return;
      const button = marker(document.elementFromPoint(touch.clientX, touch.clientY));
      if (button) open(button);
    }, {passive: true});
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !anchor) return;
      close();
      event.stopPropagation();
    }, true);
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, {capture: true, passive: true});
    function closeNotes() {
      close();
      if (dialog.open) dialog.close();
    }
    window.addEventListener('hashchange', closeNotes);
    return closeNotes;
  }
  const closeAthleteNote = athleteNotes.size ? bindAthleteNotePopup() : () => {};
  const translations = [];
  for (const attribute of ['', 'placeholder', 'aria-label', 'title']) {
    const key = 'data-i18n-en' + (attribute ? '-' + attribute : '');
    for (const node of document.querySelectorAll('[' + key + ']')) {
      const chinese = attribute ? node.getAttribute(attribute) : node.textContent;
      const english = node.getAttribute(key);
      translations.push(() => {
        if (attribute) node.setAttribute(attribute, tr(chinese, english));
        else node.textContent = tr(chinese, english);
      });
    }
  }
  function translatePage() {
    root.lang = tr('zh-CN', 'en');
    languageSelect.value = language;
    translations.forEach(apply => apply());
    closeAthleteNote();
    renderAthleteNotes();
  }
  let scopes = [];
  let rankRows = [];
  let rankCounts = null;
  let archiveRows;
  let activeMeetRows;
  let routeVersion = 0;
  let requestedHref;
  const filters = {years: [], genders: [], classes: [], divisions: [], meetTypes: [], discipline: 'SBD', sort: 'gl'};
  // Only a manual gender choice narrows the options in the weight-class menu.
  const sections = document.getElementById('rankings');
  const form = document.querySelector('.filters');
  const rankingView = document.getElementById('ranking-view');
  const athleteView = document.getElementById('athlete-view');
  const archiveRecords = document.getElementById('athlete-records');
  const rankingTitle = document.getElementById('page-heading').textContent;
  const rankingSubtitle = document.getElementById('page-subtitle').textContent;
  const recordsView = document.getElementById('records-view');
  const recordsContent = document.getElementById('records-content');
  const recordsSelect = document.getElementById('records-discipline');
  const projectNav = document.querySelector('.project-nav');
  const modeBlock = document.querySelector('.mast-mode');
  const archiveTitle = 'IPFcn运动员成绩档案';
  const archiveSubtitle = 'IPFcn ATHLETE RESULTS ARCHIVE';
  const meetNames = {domestic: '国内赛', international: '国际赛'};
  const disciplineName = value => value === 'B' ? tr('卧推举单项', 'Bench Press') : tr('力量举三项', 'Powerlifting');
  const emptyMark = '—';
  function statusLabel(row) {
    if (row.status === 'NS') return tr('未到场 / NS', 'No show / NS');
    return row.status === 'OVERWEIGHT' ? tr('称重超重', 'Overweight') : tr('未完赛 / DNF', 'DNF');
  }
  const shownColumn = (key, discipline) => discipline !== 'B' || !['squat', 'deadlift', 'total'].includes(key);
  function meetsHomeScope(row) {
    return (!filters.years.length || filters.years.includes(row.year)) &&
      (!filters.meetTypes.length || filters.meetTypes.includes(row.meet_type));
  }
  const visibleGroupSize = 25;
  const listAll = new Set();
  const genderName = {M: '男子', F: '女子'};
  const genderLabel = sex => tr(genderName[sex], sex === 'M' ? 'Men' : 'Women');
  const meetTypeLabel = type => tr(meetNames[type], type === 'domestic' ? 'Domestic' : 'International');
  const classText = value => value ? tr(value.replace('+', '以上'), value) : '—';
  const englishDivisions = {
    '少年组': 'Sub-Junior', '青年组': 'Junior', '公开组': 'Open', '大学生组': 'University',
    '大师组': 'Masters', '大师一组': 'Masters I', '大师二组': 'Masters II',
    '大师三组': 'Masters III', '大师四组': 'Masters IV', '视障公开组': 'Visually Impaired Open',
    '特奥组': 'Special Olympics', '特奥少年组': 'Special Olympics Sub-Junior',
    '特奥青年组': 'Special Olympics Junior', '特奥公开组': 'Special Olympics Open'
  };
  const divisionLabel = value => tr(value, englishDivisions[value] || value);
  function ordinal(place) {
    const suffix = (place % 100 >= 11 && place % 100 <= 13) ? 'th' : ({1: 'st', 2: 'nd', 3: 'rd'}[place % 10] || 'th');
    return place + suffix;
  }
  const divisionOrder = ['少年组', '青年组', '公开组', '大师组', '大师一组', '大师二组', '大师三组', '大师四组', '大学生组'];
  function divisionsForRows(rows) {
    const available = new Set(rows.flatMap(row => recordPlaces(row).map(place => place.division)).filter(Boolean));
    return [...divisionOrder.filter(value => available.has(value)),
      ...[...available].filter(value => !divisionOrder.includes(value)).sort((a, b) => a.localeCompare(b, 'zh-CN'))];
  }
  const limits = {years: [], genders: ['M', 'F'], divisions: [], meetTypes: Object.keys(meetNames), classes: []};
  let rankingPanelReady = false;
  function initHomeFilters(rows) {
    if (rankingPanelReady) return;
    scopes = rows;
    const latest = Math.max(2017, ...catalog.meets.map(row => row.year));
    limits.years = Array.from({length: latest - 2017 + 1}, (_, i) => latest - i);
    limits.classes = [...new Set(rows.map(row => row.weight_class).filter(Boolean))].sort((a,b) => numericClass(a)-numericClass(b));
    limits.divisions = divisionsForRows(rows);
    rankingPanel.populate();
    rankingPanelReady = true;
  }
  const allText = {years: '全部年份', genders: '男女全部', classes: '全部级别', meetTypes: '全部赛事', divisions: '全部年龄组'};
  const allEnglish = {years: 'All years', genders: 'Men and women', classes: 'All classes', meetTypes: 'All meet types', divisions: 'All divisions'};
  const allLabel = key => tr(allText[key], allEnglish[key]);
  const athleteKey = row => row.gender + '/' + row.athlete_id;
  const meetView = document.getElementById('meet-view');
  const meetForm = meetView.querySelector('form');
  const meetSections = document.getElementById('meet-rankings');
  const meetSearchInput = document.getElementById('meet-athlete-search');
  let currentMeet = null;
  let meetSearchIndex = [];
  const searchInput = document.getElementById('athlete-search');
  const searchMatches = document.getElementById('athlete-matches');
  const searchStatus = document.getElementById('search-status');
  function athleteSearchEntry(record, classes, aliases) {
    const names = new Set();
    for (const name of [record.name, record.name_sort, athleteName(record, 'en'), ...aliases].filter(Boolean)) {
      names.add(searchKey(name));
      const parts = name.trim().split(/\s+/);
      if (parts.length > 1) names.add(searchKey([...parts.slice(1), parts[0]].join('')));
    }
    return {record, names: [...names], classes};
  }
  // The 2021 archived tables publish the year. Tournament reports establish their relative order.
  const earlyMeetOrder = ['ipfcn-north-2021', 'ipfcn-south-2021', 'ipfcn-southwest-2021', 'ipfcn-central-2021'];
  const competitionKeywords = [
    ['全国锦标赛', '全锦赛 全国赛 quanguo quanjinsai'],
    ['世界经典力量举公开锦标赛', '世锦赛 世界赛 shijinsai'],
    ['世界少年暨青年', '世青赛 shiqingsai'],
    ['亚洲经典力量举锦标赛', '亚锦赛 yajinsai'],
    ['亚洲公开组暨大师组', '亚锦赛 yajinsai'],
    ['亚洲少年暨青年', '亚青赛 yaqingsai'],
    ['大学生', 'daxuesheng'], ['粤港澳大湾区', '大湾区 dawanqu'],
    ['华北', 'huabei'], ['华东', 'huadong'], ['华中', 'huazhong'], ['华南', 'huanan'], ['西南', 'xinan']
  ];
  const meetsNewestFirst = [...byMeet.values()].sort((a, b) => {
    const byDate = b.meet_start.localeCompare(a.meet_start) || b.meet_end.localeCompare(a.meet_end);
    if (byDate) return byDate;
    if (earlyMeetOrder.includes(a.meet_id) && earlyMeetOrder.includes(b.meet_id)) {
      return earlyMeetOrder.indexOf(a.meet_id) - earlyMeetOrder.indexOf(b.meet_id);
    }
    return a.meet_id.localeCompare(b.meet_id, 'en');
  });
  function indexMeets() {
    return meetsNewestFirst.map((record, order) => {
      const names = [...(record.alternate_names || []), record.meet_name, record.meet_name_en || '', meetTitle(record, 'zh'), meetTitle(record, 'en'),
        record.location || '', record.location_en || '', record.meet_type === 'international' ? '国际赛 international' : '国内赛 domestic'];
      if (record.meet_type === 'domestic') names.push(record.meet_name.replace(/IPF(?![A-Za-z])/g, 'IPFcn'));
      for (const [title, keywords] of competitionKeywords) {
        if (record.meet_name.includes(title)) names.push(...keywords.split(' '));
      }
      return {kind: 'meet', record, order, names: names.map(searchKey)};
    });
  }
  const meetSelect = document.getElementById('meet-select');
  const meetPicker = document.getElementById('meet-picker');
  const meetChoices = document.getElementById('meet-choices');
  function meetMediaLink(meet) {
    if (!meet?.broadcast) return null;
    const {live, replay, timeZone} = meet.broadcast;
    const today = live && new Intl.DateTimeFormat('sv-SE', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date());
    const current = Boolean(live && meet.meet_start <= today && today <= meet.meet_end);
    const label = current ? 'LIVE' : meet.broadcast.clip ? tr('赛事片段', 'Meet footage') : tr('比赛回放', 'Replay');
    const link = element('a', label, 'meet-media' + (current ? ' is-live' : ''));
    link.href = current ? live : replay;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.setAttribute('aria-label', meetTitle(meet) + ' · ' + (current ? tr('比赛直播', 'Live broadcast') : label));
    return link;
  }
  function meetChoice(row, from) {
    const item = element('div', undefined, 'meet-choice');
    const link = homeMeetLink(row, from);
    item.append(link);
    const media = meetMediaLink(row);
    if (media) item.append(media);
    else if (from === 'search') link.append(element('small', tr('赛事', 'Competition')));
    return item;
  }
  function refreshMeetSelect() {
    const meets = meetsNewestFirst.filter(row => meetsHomeScope(row) && row.disciplines.includes(filters.discipline));
    const empty = filters.meetTypes.length === 1 ? tr('当前筛选条件下暂无赛事', 'No competitions match these filters')
      : tr('所选年份暂无赛事', 'No competitions for the selected years');
    meetSelect.querySelector('.selection').textContent = meets.length ? tr('选择赛事', 'Select a competition') : empty;
    meetSelect.setAttribute('aria-disabled', String(!meets.length));
    meetChoices.replaceChildren(...meets.map(row => meetChoice(row, 'meet-select')));
    if (!meets.length) meetPicker.open = false;
  }
  const fields = {
    rank: ['排名', 'RANK', 70], name: ['姓名', 'NAME', 230], year: ['年份', 'YEAR', 70],
    weight_class: ['级别', 'CLASS / kg', 100], bodyweight: ['体重', 'BW / kg', 120],
    squat: ['蹲举', 'SQUAT / kg', 128], bench: ['卧推举', 'BENCH PRESS / kg', 128],
    deadlift: ['硬举', 'DEADLIFT / kg', 128], total: ['总成绩', 'TOTAL / kg', 155], gl: ['GL系数', 'IPF GL', 159]
  };
  const resultColumns = Object.keys(fields);
  fields.team = ['代表队', 'TEAM', 70];
  fields.meet_name = ['赛事与日期', 'COMPETITION / DATE', 295];
  fields.class_place = ['级别名次', 'CLASS PLACE', 188];
  const columnTitles = {rank: 'Rank', name: 'Name', year: 'Year', weight_class: 'Class', bodyweight: 'BW',
    squat: 'Squat', bench: 'Bench Press', deadlift: 'Deadlift', total: 'Total', gl: 'IPF GL', team: 'Team',
    meet_name: 'Competition / Date', class_place: 'Class place'};
  const historyColumns = ['meet_name', 'class_place', 'weight_class', 'bodyweight', 'squat', 'bench', 'deadlift', 'total', 'gl'];
  const medals = ['', '🥇', '🥈', '🥉'];
  const modeTitles = {
    gl: ['GL系数总排名', 'Overall GL Rankings'], total: ['级别总成绩排名', 'Total Rankings by Weight Class'],
    classSquat: ['级别蹲举排名', 'Squat Rankings by Weight Class'],
    classBench: ['级别卧推举排名', 'Bench Press Rankings by Weight Class'],
    classDeadlift: ['级别硬举排名', 'Deadlift Rankings by Weight Class']
  };
  const metricNamesEn = {gl: 'IPF GL points', total: 'total', squat: 'squat', bench: 'bench press', deadlift: 'deadlift'};
  function restoreSort(value, discipline = 'SBD') {
    if (discipline === 'B') return value === 'gl' ? 'gl' : 'classBench';
    if (value === 'totalOverall') return 'total';
    if (singleLifts.includes(value)) return classSortByMetric[value];
    return isClassSort(value) ? value : 'gl';
  }
  function setSortParam(params, sort, discipline) {
    if (sort === restoreSort(null, discipline)) params.delete('sort');
    else params.set('sort', sort);
  }
  function element(tag, text, cls) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }
  function bilingual(node, zh, en, caption = en) {
    node.append(element('span', tr(zh, en)));
    if (language === 'zh') node.append(element('small', caption));
  }
  function searchKey(name) {
    return name.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]/gu, '');
  }
  function searchScore(entry, query, terms) {
    if (entry.kind === 'meet') {
      const names = entry.names;
      const year = String(entry.record.year);
      if (!terms.every(term => term === year || names.some(name => name.includes(term)))) return null;
      if (names.includes(query)) return 0;
      if (query === year || names.some(name => name.startsWith(query))) return 1;
      return 2;
    }
    if (entry.names.includes(query)) return 0;
    if (entry.names.some(name => name.startsWith(query))) return 1;
    return entry.names.some(name => name.includes(query)) ? 2 : null;
  }
  function setupSearch(searchInput, searchMatches, searchStatus, source, linkFor, withMeets = false) {
    let searchResults = [];
    let renderedValue = '';
    let searchVersion = 0;
    let pressedPointer = null;
    let releaseTimer;
    function clearPress() {
      clearTimeout(releaseTimer);
      pressedPointer = null;
    }
    function closeMatches() {
      searchVersion++;
      searchMatches.hidden = true;
      searchStatus.textContent = '';
      clearPress();
    }
    async function showMatches() {
      const version = ++searchVersion;
      const inputValue = searchInput.value;
      const query = searchKey(inputValue);
      if (!query) {
        searchResults = [];
        searchMatches.replaceChildren();
        closeMatches();
        return;
      }
      // Isolate the year even in unspaced Chinese, e.g. 2025华南 or 泉州2025.
      const terms = searchInput.value.replace(/(20\d{2})(?:\s*年)?/g, ' $1 ').trim()
        .split(/\s+/).map(searchKey).filter(Boolean);
      let entries;
      try {
        entries = await source();
      } catch (error) {
        if (version === searchVersion) {
          searchMatches.hidden = true;
          searchStatus.textContent = tr('搜索暂时无法加载。', 'Search could not be loaded.');
          renderedValue = '';
        }
        return;
      }
      if (version !== searchVersion) return;
      renderedValue = inputValue;
      searchResults = [];
      for (const entry of entries) {
        const score = searchScore(entry, query, terms);
        if (score !== null) searchResults.push({entry, score});
      }
      searchResults.sort((a, b) => {
        if (a.entry.kind !== b.entry.kind) return a.entry.kind === 'meet' ? 1 : -1;
        if (a.entry.kind === 'meet') return a.entry.order - b.entry.order;
        return a.score - b.score || a.entry.record.name_sort.localeCompare(b.entry.record.name_sort);
      });
      const fragment = document.createDocumentFragment();
      const nameCounts = new Map();
      for (const {entry} of searchResults) {
        if (entry.kind === 'meet') continue;
        const name = athleteName(entry.record);
        nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
      }
      for (const {entry} of searchResults) {
        const row = entry.record;
        if (entry.kind === 'meet') {
          fragment.append(meetChoice(row, 'search'));
          continue;
        }
        const link = linkFor(row);
        link.dataset.kind = 'athlete';
        let details = [genderLabel(row.gender), entry.classes.map(value => optionText('classes', value)).join(' / ')].filter(Boolean).join(' · ');
        if (nameCounts.get(athleteName(row)) > 1) {
          const score = resultDiscipline(row) === 'B' ? tr('卧推举 ', 'Bench press ') + row.bench : tr('总成绩 ', 'Total ') + row.total;
          details += ' · ' + row.year + ' · ' + (isUnplacedResult(row) ? statusLabel(row) : score + ' kg');
        }
        const result = withAthleteNote(row, link);
        if (result === link) {
          link.append(element('small', details));
        } else {
          link.setAttribute('aria-label', athleteName(row) + ' · ' + details);
          result.classList.add('athlete-note-search');
          result.append(element('small', details));
        }
        fragment.append(result);
      }
      if (!searchResults.length) fragment.append(element('p', withMeets
        ? tr('未找到匹配的运动员或赛事', 'No matching athletes or competitions')
        : tr('未找到匹配的运动员', 'No matching athletes'), 'no-athletes'));
      searchMatches.replaceChildren(fragment);
      searchMatches.scrollTop = 0;
      searchMatches.hidden = false;
      const n = searchResults.length;
      searchStatus.textContent = withMeets ? tr('找到 ' + n + ' 条结果', n + (n === 1 ? ' result' : ' results')) :
        tr('找到 ' + n + ' 位运动员', n + (n === 1 ? ' athlete' : ' athletes'));
    }
    const lookup = searchInput.closest('.athlete-lookup');
    function updateQuery() {
      if (pressedPointer === null && (searchMatches.hidden || searchInput.value !== renderedValue)) showMatches();
    }
    // Keep the tapped link in the DOM if the keyboard commits text during the press.
    searchMatches.addEventListener('pointerdown', event => {
      if (!event.target.closest('a') || !plainClick(event) || event.isPrimary === false) return;
      clearPress();
      pressedPointer = event.pointerId;
      if (document.activeElement === searchInput) event.preventDefault();
    });
    function resumeInput() {
      clearPress();
      if (!searchMatches.hidden) updateQuery();
    }
    function releasePointer(event) {
      if (pressedPointer !== event.pointerId) return;
      if (event.type === 'pointercancel' || !searchMatches.contains(event.target)) {
        resumeInput();
        return;
      }
      // Some keyboards send their final input between pointerup and the native click.
      // Release abandoned presses as well (e.g. after a long press without a click).
      releaseTimer = setTimeout(resumeInput, 600);
    }
    document.addEventListener('pointerup', releasePointer);
    document.addEventListener('pointercancel', releasePointer);
    searchMatches.addEventListener('click', clearPress, true);
    searchInput.addEventListener('input', updateQuery);
    searchInput.addEventListener('focus', updateQuery);
    lookup.addEventListener('focusout', event => {
      if (pressedPointer === null && event.relatedTarget && !lookup.contains(event.relatedTarget) &&
          !event.relatedTarget.closest?.('#athlete-note-dialog')) closeMatches();
    });
    document.addEventListener('click', event => {
      if (!lookup.contains(event.target) && !event.target.closest?.('#athlete-note-dialog')) closeMatches();
    });
    lookup.addEventListener('keydown', async event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        searchInput.focus();
        closeMatches();
        return;
      }
      if (event.key === 'Enter' && event.target === searchInput) {
        event.preventDefault();
        if (searchMatches.hidden || searchInput.value !== renderedValue) await showMatches();
        const links = [...searchMatches.querySelectorAll('a:not(.meet-media)')];
        if (!links.length) return;
        const exact = links.filter((_, index) => searchResults[index].score === 0);
        if (links.length === 1) links[0].click();
        else if (exact.length === 1) exact[0].click();
        else links[0].focus();
        return;
      }
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      event.preventDefault();
      if (searchMatches.hidden || searchInput.value !== renderedValue) await showMatches();
      const links = [...searchMatches.querySelectorAll('a')];
      if (!links.length) return;
      const next = links.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1);
      if (next < 0) searchInput.focus();
      else links[Math.min(next, links.length - 1)].focus();
    });
    function release() {
      closeMatches();
      searchResults = [];
      renderedValue = '';
      searchMatches.replaceChildren();
    }
    return {close: closeMatches, refresh: showMatches, release};
  }
  function optionText(key, value) {
    if (key === 'genders') return genderLabel(value);
    if (key === 'meetTypes') return meetTypeLabel(value);
    if (key === 'classes') return value.endsWith('+') ? tr(parseFloat(value) + ' kg 以上', value + ' kg') : value + ' kg';
    if (key === 'divisions') return divisionLabel(value);
    return String(value);
  }
  function updateFilter(detail, filters) {
    const key = detail.dataset.key;
    const selected = filters[key];
    for (const input of detail.querySelectorAll('input')) {
      const value = key === 'years' ? Number(input.value) : input.value;
      input.checked = input.value === '*' ? !selected.length : selected.includes(value);
    }
    const display = selected.map(value => optionText(key, value));
    const summary = detail.querySelector('.selection');
    summary.textContent = display.length ? display.join(tr('、', ', ')) : allLabel(key);
    summary.title = summary.textContent;
  }
  function checkbox(key, value) {
    const label = element('label');
    const input = element('input');
    input.type = 'checkbox';
    input.value = value;
    label.append(input, element('span', value === '*' ? allLabel(key) : optionText(key, value)));
    return label;
  }
  function setupFilterPanel(form, filters, limits, initialClasses, scopedRecords, changed) {
    const panel = {manualGenders: [], classesByGender: initialClasses};
    const modes = document.getElementById(form === meetForm ? 'meet-sort' : 'sort');
    const classMetricField = form.querySelector('.class-metric-field');
    const classMetric = classMetricField.querySelector('select');
    function syncDiscipline() {
      if (form !== meetForm) {
        const appearing = scopedRecords().filter(row => resultDiscipline(row) === filters.discipline);
        panel.classesByGender = new Map(limits.genders.map(gender => {
          const used = new Set(appearing.filter(row => row.gender === gender).map(row => row.weight_class));
          return [gender, limits.classes.filter(value => used.has(value))];
        }));
      }
      if (filters.discipline === 'B' && filters.sort !== 'gl') filters.sort = 'classBench';
    }
    function syncSort() {
      const byClass = isClassSort(filters.sort);
      const mode = byClass ? 'total' : 'gl';
      form.dataset.mode = mode;
      for (const button of modes.querySelectorAll('[data-mode]')) {
        button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
        if (button.dataset.mode === 'total') {
          button.textContent = filters.discipline === 'B'
            ? tr('卧推举级别排名', 'Bench press by weight class') : tr('级别排名', 'Weight-class rankings');
        }
      }
      const classField = form.querySelector('[data-key="classes"]');
      classField.hidden = !byClass;
      if (!byClass) classField.open = false;
      classMetricField.hidden = !byClass || filters.discipline === 'B';
      classMetric.value = byClass ? rankingMetric(filters.sort) : 'total';
    }
    function refreshClasses(detail) {
      const genders = panel.manualGenders.length ? panel.manualGenders : limits.genders;
      const available = new Set(genders.flatMap(gender => panel.classesByGender.get(gender)));
      filters.classes = filters.classes.filter(value => available.has(value));
      if (filters.classes.length === available.size) filters.classes = [];
      const groups = element('div', undefined, 'class-groups');
      for (const gender of genders) {
        const group = element('fieldset');
        group.append(element('legend', tr(genderName[gender] + '级别', gender === 'M' ? "Men’s classes" : "Women’s classes")));
        for (const value of panel.classesByGender.get(gender)) group.append(checkbox('classes', value));
        groups.append(group);
      }
      detail.querySelector('.options').replaceChildren(checkbox('classes', '*'), groups);
      updateFilter(detail, filters);
    }
    function gendersForClasses() {
      if (!filters.classes.length) return panel.manualGenders;
      const scope = panel.manualGenders.length ? panel.manualGenders : limits.genders;
      const matches = scope.filter(gender =>
        panel.classesByGender.get(gender).some(value => filters.classes.includes(value)));
      return matches.length === limits.genders.length ? [] : matches;
    }
    function syncFilters() {
      if (filters.sort === 'gl') {
        filters.classes = [];
        filters.genders = [...panel.manualGenders];
      }
      syncDiscipline();
      syncSort();
      for (const detail of form.querySelectorAll('details')) {
        if (detail.dataset.key === 'classes') refreshClasses(detail);
        else if (detail.dataset.key === 'divisions' && form !== meetForm) {
          limits.divisions = divisionsForRows(scopedRecords().filter(row => resultDiscipline(row) === filters.discipline));
          filters.divisions = filters.divisions.filter(value => limits.divisions.includes(value));
          detail.querySelector('.options').replaceChildren(...['*', ...limits.divisions].map(value => checkbox('divisions', value)));
          updateFilter(detail, filters);
        }
        else updateFilter(detail, filters);
      }
    }
    function bindPanel() {
      for (const detail of form.querySelectorAll('details')) {
        const key = detail.dataset.key;
        const options = detail.querySelector('.options');
        options.addEventListener('change', event => {
          if (detail.hidden) return;
          const choices = [...options.querySelectorAll('input')].filter(input => input.value !== '*');
          const selected = new Set(choices.filter(input => input.checked).map(input => input.value));
          // The available divisions change with the year and competition type.
          // An explicit division choice must survive a later expansion of that scope.
          const allSelected = key !== 'divisions' && choices.every(input => selected.has(input.value));
          let selection = event.target.value === '*' || allSelected
            ? [] : limits[key].filter(value => selected.has(String(value)));
          if (key === 'genders') {
            const inferred = !panel.manualGenders.length && filters.genders.length === 1;
            if (inferred && event.target.checked && event.target.value !== '*') selection = [event.target.value];
            panel.manualGenders = selection;
            filters.genders = selection;
            syncFilters();
          } else {
            filters[key] = selection;
            if (key === 'meetTypes' || key === 'years') {
              syncFilters();
              filters.genders = gendersForClasses();
              updateFilter(form.querySelector('[data-key=genders]'), filters);
            }
            if (key === 'classes') {
              filters.genders = gendersForClasses();
              updateFilter(form.querySelector('[data-key=genders]'), filters);
            }
            updateFilter(detail, filters);
          }
          changed();
        });
        detail.addEventListener('toggle', () => {
          if (detail.open) for (const peer of form.querySelectorAll('details[open]')) if (peer !== detail) peer.open = false;
        });
      }
      document.addEventListener('click', event => {
        for (const detail of form.querySelectorAll('details[open]')) if (!detail.contains(event.target)) detail.open = false;
      });
      document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        const open = form.querySelector('details[open]');
        if (open) { open.open = false; open.querySelector('summary').focus(); }
      });
      form.addEventListener('submit', event => event.preventDefault());
      modes.addEventListener('click', event => {
        const button = event.target.closest('button[data-mode]');
        if (!button || button.getAttribute('aria-pressed') === 'true') return;
        filters.sort = button.dataset.mode === 'total' && filters.discipline === 'B' ? 'classBench' : button.dataset.mode;
        syncFilters();
        changed();
      });
      classMetric.addEventListener('change', () => {
        filters.sort = classSortByMetric[classMetric.value];
        changed();
      });
    }
    panel.sync = syncFilters;
    panel.gendersForClasses = gendersForClasses;
    panel.populate = () => {
      for (const detail of form.querySelectorAll('details')) {
        const key = detail.dataset.key;
        if (key !== 'classes') detail.querySelector('.options').replaceChildren(...['*', ...limits[key]].map(value => checkbox(key, value)));
      }
      syncFilters();
    };
    bindPanel();
    return panel;
  }
  function format(key, row) {
    if (key === 'weight_class') return classText(row.weight_class);
    if (key === 'rank' && isUnplacedResult(row)) return emptyMark;
    if (row[key] == null) return emptyMark;
    if (key === 'bodyweight' || key === 'gl') return row[key].toFixed(2);
    return String(row[key]);
  }
  function appendNameWithStatus(cell, name, record) {
    if (!isUnplacedResult(record)) {
      cell.append(name);
      return;
    }
    const line = element('span', undefined, 'name-with-status');
    if (!name.title) name.title = name.textContent;
    line.append(name, element('span', statusLabel(record), 'result-status-label'));
    cell.append(line);
  }
  function addHead(table, keys, metric) {
    const widths = keys.map(key => fields[key][2]);
    const sum = widths.reduce((a, b) => a + b, 0);
    const cols = element('colgroup');
    const head = element('thead'); const row = element('tr');
    keys.forEach((key, index) => {
      const col = element('col'); col.style.width = `${100 * widths[index] / sum}%`; cols.append(col);
      const th = element('th', undefined, key); th.scope = 'col';
      if (key === 'class_place' && singleLifts.includes(metric)) {
        const english = columnTitles[metric] + ' rank';
        bilingual(th, fields[metric][0] + '排名', english, english.toUpperCase());
      } else {
        bilingual(th, fields[key][0], columnTitles[key], fields[key][1]);
      }
      if (language === 'en' && fields[key][1].endsWith('/ kg')) th.append(element('small', 'kg'));
      row.append(th);
    });
    head.append(row); table.append(cols, head);
  }
  const refereeLabels = {
    W: ['白灯', 'white light'], F: ['红灯', 'red light'],
    R: ['红卡', 'red card'], B: ['蓝卡', 'blue card'], Y: ['黄卡', 'yellow card']
  };
  function appendJudging(item, decision) {
    if (decision.judges) {
      const lights = element('span', undefined, 'referee-panel');
      lights.setAttribute('aria-hidden', 'true');
      const seats = [tr('左裁判', 'Left referee'), tr('中裁判', 'Centre referee'), tr('右裁判', 'Right referee')];
      const complete = decision.judges.every(Boolean);
      const labels = [];
      decision.judges.forEach((code, index) => {
        if (!code) return;
        const seat = element('span', undefined, 'referee-seat');
        seat.style.gridColumn = String(index + 1);
        for (const color of code) {
          const mark = element('span', undefined, 'referee-mark');
          mark.dataset.signal = color;
          seat.append(mark);
        }
        lights.append(seat);
        const label = [...code].map(color => tr(...refereeLabels[color])).join(' / ');
        labels.push(complete ? label : seats[index] + tr('：', ': ') + label);
      });
      const prefix = complete ? tr('现场裁判从左至右：', 'Platform referees, left to right: ') : '';
      const description = decision.reviewed_from_video ? tr('录像判读：', 'Video assessment: ') : prefix;
      const summary = description + labels.join(tr('、', ', '));
      lights.title = summary;
      item.append(lights, element('span', ' ' + summary, 'sr-only'));
    }
    if (decision.white_votes !== undefined) {
      const votes = decision.white_votes === 1
        ? tr('一白两红', '1 white, 2 red')
        : tr('两白一红', '2 white, 1 red');
      item.append(element('span', votes + tr('（席位不详）', ' (order unknown)'), 'attempt-jury'));
    }
    if (decision.status === 'timed_out') {
      item.append(element('span', tr('超时未试举', 'Timed out'), 'attempt-jury'));
    }
    if (decision.jury) {
      const label = decision.jury === 'good' ? tr('仲裁改判成功', 'Jury: good lift') : tr('仲裁改判失败', 'Jury: no lift');
      item.append(element('span', label, 'attempt-jury'));
    } else if (decision.scoreboard_change) {
      const label = decision.scoreboard_change === 'good' ? tr('改判成功', 'Changed to good lift') : tr('改判失败', 'Changed to no lift');
      item.append(element('span', label, 'attempt-jury'));
    }
  }

  function appendLiftAttempts(cell, key, record) {
    const lift = singleLifts.indexOf(key);
    if (lift < 0 || !Array.isArray(record.attempts)) return;
    const values = record.attempts.slice(lift * 3, lift * 3 + 3);
    const decisions = values.map((_, i) => record.judging?.[lift * 3 + i]);
    const known = values.filter((value, i) => (Number.isFinite(value) && value !== 0) || decisions[i]?.status === 'passed').length;
    if (!known) return;

    const list = element('ul', undefined, 'lift-attempts');
    list.setAttribute('role', 'list');
    list.setAttribute('aria-label', tr('试举成绩', 'Attempts'));
    values.forEach((value, index) => {
      const decision = decisions[index];
      const passed = decision?.status === 'passed';
      if (!passed && (!Number.isFinite(value) || value === 0)) return;
      const number = index + 1;
      const weight = passed ? tr('弃举', 'Pass') : Math.abs(value);
      const outcome = value > 0 ? tr('成功', 'good lift') : tr('失败', 'no lift');
      const description = passed
        ? tr(`第 ${number} 把，弃举`, `Attempt ${number}, passed`)
        : tr(`第 ${number} 把，${weight} 公斤，${outcome}`, `Attempt ${number}, ${weight} kg, ${outcome}`);
      const item = element('li', undefined, 'lift-attempt');
      item.dataset.attempt = number;
      item.title = description;
      const visible = element('span');
      visible.setAttribute('aria-hidden', 'true');
      if (known < 3) visible.append(element('sup', number, 'attempt-number'));
      visible.append(element(value < 0 ? 'del' : 'span', weight));
      item.append(visible, element('span', description, 'sr-only'));
      if (decision && !passed) appendJudging(item, decision);
      list.append(item);
    });
    cell.append(list);
  }

  function archiveCell(key, record, placings) {
    const cell = element('td', undefined, key + (key === (resultDiscipline(record) === 'B' ? 'bench' : 'total') ? ' primary' : ''));
    if (key === 'meet_name') {
      const link = element('a', undefined, 'meet-link');
      const params = new URLSearchParams({meet: record.meet_id});
      if (resultDiscipline(record) === 'B') params.set('discipline', 'B');
      link.href = '#' + params.toString();
      link.append(element('span', meetTitle(record)));
      link.addEventListener('click', event => {
        if (!plainClick(event)) return;
        event.preventDefault();
        const region = link.closest('.table-scroll');
        window.IPFcnNavigation.replaceState({...history.state, archivePosition: {scrollY: window.scrollY, scrollLeft: region.scrollLeft, record: record.record_id}}, '');
        window.IPFcnNavigation.pushState({meetOrigin: location.hash}, '', link.href);
        showRoute();
      });
      appendNameWithStatus(cell, link, record);
      const meet = byMeet.get(record.meet_id);
      const media = meetMediaLink(meet);
      if (media) cell.append(media);
      if (meet.meet_start !== meet.meet_end && record.meet_date && !record.meet_end_date && record.status !== 'NS') {
        cell.append(element('small', tr('参赛日 ', 'Competition day · ') + record.meet_date, 'athlete-meet-day'));
      }
      cell.append(element('small', meetPeriod(meet), 'meet-date'));
      const venue = meetVenue(meet);
      if (venue) cell.append(element('small', venue, 'archive-venue'));
      cell.title = meetTitle(record, 'en');
    } else if (key === 'class_place') {
      for (const {division, place} of placings || recordPlaces(record)) {
        const line = element('div', undefined, 'placing');
        if (medals[place]) {
          const medal = element('span', medals[place], 'medal');
          medal.setAttribute('aria-hidden', 'true');
          line.append(medal);
        }
        line.append(element('span', place != null ? tr('第 ' + place + ' 名', ordinal(place)) : record.place_basis === 'guest' ? tr('来宾', 'Guest') : emptyMark));
        if (division) line.append(element('small', divisionLabel(division)));
        cell.append(line);
      }
    } else if (key === 'weight_class') {
      cell.textContent = classText(record.placement_weight_class || record.weight_class);
    } else {
      cell.textContent = format(key, record);
      appendLiftAttempts(cell, key, record);
    }
    return cell;
  }
  const meetLiftPlaces = new Map();
  function competitionLiftPlaces(record, metric) {
    const key = record.meet_id + '/' + metric;
    if (!meetLiftPlaces.has(key)) meetLiftPlaces.set(key, liftPlacings(currentMeet.rows, metric));
    return meetLiftPlaces.get(key).get(record.record_id);
  }
  function plainClick(event) {
    return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
  }
  function saveRankingPosition(recordId, focusControl) {
    const scrollRegions = [...sections.querySelectorAll('.table-scroll')].map(region => region.scrollLeft);
    const ranking = {filters, manualGenders: rankingPanel.manualGenders, expanded: [...listAll],
      scrollY: window.scrollY, scrollRegions, focus: recordId, focusControl};
    if (focusControl) ranking.search = searchInput.value;
    window.IPFcnNavigation.replaceState({ranking}, '');
  }
  function homeMeetHash(row) {
    const params = new URLSearchParams({meet: row.meet_id});
    if (filters.discipline === 'B') params.set('discipline', 'B');
    setSortParam(params, filters.sort, filters.discipline);
    return '#' + params.toString();
  }
  function openHomeMeet(row, focusControl) {
    saveRankingPosition(null, focusControl);
    window.IPFcnNavigation.pushState({fromRankings: true}, '', homeMeetHash(row));
    showRoute();
  }
  function homeMeetLink(row, from) {
    const link = element('a', meetTitle(row), 'athlete meet-search-link');
    link.dataset.kind = 'meet';
    link.href = homeMeetHash(row);
    link.addEventListener('click', event => {
      if (!plainClick(event)) return;
      event.preventDefault();
      if (from === 'meet-select') meetPicker.open = false;
      openHomeMeet(row, from);
    });
    return link;
  }
  function createAthleteLink(record, fromSearch = false) {
    const link = element('a', athleteName(record), 'athlete');
    const id = athleteKey(record);
    link.href = '#athlete=' + encodeURIComponent(id);
    link.title = tr('查看' + record.name + '的比赛成绩', 'View results for ' + athleteName(record, 'en'));
    link.addEventListener('click', event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      saveRankingPosition(record.record_id, fromSearch ? 'search' : '');
      window.IPFcnNavigation.pushState({fromRankings: true}, '', link.href);
      showRoute();
    });
    return link;
  }
  function resultRow(record, keys, index, singleMeet = false) {
    const tr = element('tr', undefined, 'result' + (index % 2 ? ' alternate' : ''));
    tr.dataset.record = record.record_id;
    const primary = rankingMetric((singleMeet ? meetFilters : filters).sort);
    for (const key of keys) {
      if (key === 'class_place') {
        let places = !isUnplacedResult(record) && resultDiscipline(record) === 'SBD' && singleLifts.includes(primary)
          ? competitionLiftPlaces(record, primary) : recordPlaces(record);
        if (singleMeet && meetFilters.divisions.length && (isUnplacedResult(record) || record.discipline === 'B' || singleLifts.includes(primary))) {
          places = places.filter(p => meetFilters.divisions.includes(p.division));
        }
        tr.append(archiveCell(key, record, places));
        continue;
      }
      const td = element('td', undefined, key + (key === primary ? ' primary' : ''));
      if (key === 'name') {
        const name = record.has_profile
          ? (singleMeet ? meetProfileLink(record) : createAthleteLink(record))
          : element('span', athleteName(record), 'athlete');
        appendNameWithStatus(td, withAthleteNote(record, name), record);
      } else { td.textContent = format(key, record); }
      tr.append(td);
    }
    return tr;
  }
  function addGroup(table, group, keys, singleMeet = false) {
    const body = element('tbody'); const id = `${group.gender}/${group.weightClass || ''}`;
    body.dataset.group = id;
    if (group.weightClass || (singleMeet && isClassSort(meetFilters.sort))) {
      const wc = group.weightClass; const tr = element('tr', undefined, 'group');
      const th = element('th'); th.colSpan = keys.length; th.scope = 'rowgroup';
      if (wc) {
        const kg = parseFloat(wc); const open = wc.endsWith('+');
        bilingual(th, open ? `${kg}公斤以上级` : `${kg}公斤级`, wc + ' kg', open ? `OVER ${kg} KG` : `${kg} KG`);
      } else {
        bilingual(th, '未到场', 'Did not start');
      }
      tr.append(th); body.append(tr);
    }
    const shown = singleMeet || listAll.has(id) ? group.rows.length : Math.min(visibleGroupSize, group.rows.length);
    for (let i = 0; i < shown; i++) body.append(resultRow(group.rows[i], keys, i, singleMeet));
    if (shown < (group.totalCount ?? group.rows.length)) {
      const count = (group.totalCount ?? group.rows.length) - shown;
      const more = element('tr', undefined, 'more');
      const cell = element('td');
      cell.colSpan = keys.length;
      const button = element('button', tr(`显示其余 ${count} 名`, `Show ${count} more`), 'show-more');
      button.type = 'button';
      button.addEventListener('click', async () => {
        button.disabled = true;
        listAll.add(id);
        if (group.totalCount > group.rows.length) {
          await refreshHomeResults();
          button.disabled = false;
        } else {
          const fragment = document.createDocumentFragment();
          for (let i = shown; i < group.rows.length; i++) fragment.append(resultRow(group.rows[i], keys, i));
          more.replaceWith(fragment);
        }
        const expanded = sections.querySelector(`tbody[data-group="${id}"]`);
        const first = expanded?.querySelectorAll('tr.result')[shown];
        first?.querySelector('.athlete')?.focus({preventScroll: true});
      });
      cell.append(button); more.append(cell); body.append(more);
    }
    table.append(body);
  }
  function setMode(sort, discipline) {
    const [zh, en] = discipline !== 'B' ? modeTitles[sort]
      : sort === 'gl' ? ['卧推举单项GL系数排名', 'Bench Press GL Rankings']
      : ['卧推举级别排名', 'Bench Press Rankings by Weight Class'];
    document.getElementById('mode-zh').textContent = tr(zh, en);
    document.getElementById('mode-en').textContent = en.toUpperCase();
  }
  function tableSections(groups, keys, singleMeet = false, classCharts = null) {
    const fragment = document.createDocumentFragment();
    const {discipline} = singleMeet ? meetFilters : filters;
    for (const gender of limits.genders) {
      const entries = groups.filter(g => g.gender === gender); if (!entries.length) continue;
      const sex = genderName[gender]; const section = element('section', undefined, 'ranking-section');
      const heading = element('h2', undefined, 'section-bar');
      const english = (gender === 'M' ? 'Men’s ' : 'Women’s ') + (discipline === 'B' ? 'Bench Press' : 'Powerlifting');
      bilingual(heading, sex + disciplineName(discipline), english, english.toUpperCase());
      section.append(heading);
      const blocks = classCharts ? entries.map(entry => [entry]) : [entries];
      for (const block of blocks) {
        const scroll = element('div', undefined, 'table-scroll'); scroll.tabIndex = 0;
        scroll.setAttribute('role', 'region'); scroll.setAttribute('aria-label', tr(`${sex}排名表`, genderLabel(gender) + ' rankings'));
        const table = element('table', undefined, singleMeet ? 'ranking meet-table' : 'ranking');
        if (discipline === 'B') table.classList.add('bench-results');
        if (keys.includes('team')) table.classList.add('international-table');
        table.setAttribute('aria-label', genderLabel(gender) + tr('', ' · ') + document.getElementById('mode-zh').textContent);
        table.dataset.gender = gender;
        addHead(table, keys, discipline === 'B' ? undefined : rankingMetric((singleMeet ? meetFilters : filters).sort));
        for (const entry of block) addGroup(table, entry, keys, singleMeet);
        scroll.append(table); section.append(scroll);
        if (classCharts && block[0].weightClass) {
          const host = element('div');
          section.append(host);
          classCharts.push({host, gender, weightClass: block[0].weightClass, rows: block[0].classRows});
        }
      }
      fragment.append(section);
    }
    return fragment;
  }
  function render() {
    const metric = rankingMetric(filters.sort);
    setMode(filters.sort, filters.discipline);
    const ranked = filters.discipline === 'B' ? rankRows.filter(row => isUnplacedResult(row) || (filters.sort === 'gl' ? row.gl != null : row.weight_class)) : rankRows;
    const groups = rankResults(ranked, filters);
    if (rankCounts) for (const g of groups) g.totalCount = rankCounts[g.gender];
    const keys = resultColumns.filter(key => shownColumn(key, filters.discipline) && (!isClassSort(filters.sort) || key !== 'weight_class'));
    const fragment = tableSections(groups, keys);
    if (!groups.length) {
      const empty = element('div', undefined, 'empty'); empty.append(element('p', tr('没有符合当前筛选条件的成绩', 'No results match these filters.')));
      const reset = element('button', tr('清除筛选', 'Clear filters')); reset.type = 'button';
      reset.addEventListener('click', () => {
        rankingPanel.manualGenders = [];
        for (const key of Object.keys(limits)) filters[key] = [];
        rankingPanel.sync(); listAll.clear(); refreshHomeResults(); form.querySelector('details:not([hidden]) summary').focus();
      });
      empty.append(reset); fragment.append(empty);
    }
    sections.replaceChildren(fragment);
    const count = groups.reduce((n, g) => n + (g.totalCount ?? g.rows.length), 0);
    document.getElementById('result-status').textContent = tr(`${fields[metric][0]}排名，${count}条结果`, `${count} results ranked by ${metricNamesEn[metric]}`);
  }
  function buildArchive(id) {
    const results = archiveRows;
    const title = tr(archiveTitle, 'IPFcn Athlete Results Archive');
    document.getElementById('page-heading').textContent = title;
    document.getElementById('page-subtitle').textContent = archiveSubtitle;
    document.getElementById('mode-zh').textContent = tr('比赛成绩', 'Competition Results');
    document.getElementById('mode-en').textContent = 'COMPETITION RESULTS';
    if (!results) {
      document.title = tr('未找到运动员', 'Athlete not found') + ' · ' + title;
      archiveRecords.replaceChildren(element('h2', tr('未找到该运动员', 'Athlete not found'), 'empty'));
      return;
    }
    const sorted = [...results].sort((a, b) => b.year - a.year ||
      (b.meet_date || '').localeCompare(a.meet_date || '') || b.total - a.total || b.gl - a.gl ||
      String(a.record_id).localeCompare(String(b.record_id)));
    const athlete = sorted[0];
    const name = athleteName(athlete);
    const englishResults = athlete.gender === 'M' ? "Men’s Results" : "Women’s Results";
    document.getElementById('mode-zh').textContent = tr(genderName[athlete.gender] + '比赛成绩', englishResults);
    document.getElementById('mode-en').textContent = englishResults.toUpperCase();
    document.title = name + ' · ' + title;
    const content = document.createDocumentFragment();
    const heading = element('h2', name, 'archive-name');
    if (language === 'zh' && /\p{Script=Han}/u.test(name) && athlete.name_en !== name && /\p{Script=Latin}/u.test(athlete.name_en || '')) {
      const englishName = element('span', '（' + athlete.name_en + '）');
      englishName.lang = 'en';
      heading.append(englishName);
    }
    if (athleteNotes.has(athleteKey(athlete))) {
      const label = element('span');
      label.append(...heading.childNodes);
      heading.append(withAthleteNote(athlete, label));
    }
    content.append(heading);
    for (const type of ['international', 'domestic']) {
      const performances = sorted.filter(row => row.meet_type === type);
      if (!performances.length) continue;
      const section = element('section', undefined, 'archive-meet-type');
      section.dataset.meetType = type;
      const count = new Set(performances.map(row => row.meet_id)).size;
      const heading = element('h2', undefined, 'section-bar');
      bilingual(heading, meetNames[type] + ' · ' + count + ' 场', meetTypeLabel(type) + ' · ' + count +
        (count === 1 ? ' meet' : ' meets'), type.toUpperCase());
      section.append(heading);
      for (const discipline of ['SBD', 'B']) {
        const records = performances.filter(row => resultDiscipline(row) === discipline);
        if (!records.length) continue;
        const subtitle = element('h3', undefined, 'archive-discipline');
        bilingual(subtitle, disciplineName(discipline), disciplineName(discipline), discipline === 'B' ? 'BENCH PRESS' : 'POWERLIFTING');
        const region = element('div', undefined, 'table-scroll');
        region.tabIndex = 0; region.setAttribute('role', 'region');
        const description = [name, meetTypeLabel(type), disciplineName(discipline)].join(' · ');
        region.setAttribute('aria-label', description);
        const table = element('table', undefined, 'ranking archive-table');
        table.setAttribute('aria-label', description);
        const keys = historyColumns.filter(key => shownColumn(key, discipline));
        if (discipline === 'B') table.classList.add('bench-results');
        addHead(table, keys);
        const body = element('tbody');
        body.dataset.meetType = type;
        body.dataset.discipline = discipline;
        records.forEach((record, index) => {
          const row = element('tr', undefined, 'result' + (index % 2 ? ' alternate' : ''));
          row.dataset.record = record.record_id;
          for (const key of keys) row.append(archiveCell(key, record));
          body.append(row);
        });
        table.append(body); region.append(table); section.append(subtitle, region);
      }
      content.append(section);
    }
    archiveRecords.replaceChildren(content);
  }

  const meetFilters = {years: [], genders: [], classes: [], divisions: [], discipline: 'SBD', sort: 'gl'};
  const meetLimits = {genders: [], classes: [], divisions: []};
  const meetParams = {genders: 'gender', classes: 'class', divisions: 'division'};
  const meetBack = document.getElementById('meet-back');
  const meetDate = document.getElementById('meet-date');
  const meetLocation = document.getElementById('meet-location');
  const archiveBack = document.getElementById('back-to-rankings');
  const clearAthlete = document.getElementById('meet-reset-athlete');
  let selectedAthlete = '';

  function meetHash(athlete = '', resetFilters = false) {
    const params = new URLSearchParams({meet: currentMeet.id});
    if (athlete) params.set('athlete', athlete);
    if (meetFilters.discipline === 'B') params.set('discipline', 'B');
    if (!resetFilters) {
      for (const [key, parameter] of Object.entries(meetParams)) {
        const options = key === 'genders' ? meetPanel.manualGenders : meetFilters[key];
        for (const value of options) params.append(parameter, value);
      }
    }
    setSortParam(params, meetFilters.sort, meetFilters.discipline);
    return '#' + params.toString();
  }
  function saveMeetPosition(record, search) {
    window.IPFcnNavigation.replaceState({...history.state, meetPosition: {
      record, search, scrollY: window.scrollY,
      scrollLeft: [...meetSections.querySelectorAll('.table-scroll')].map(el => el.scrollLeft)
    }}, '');
  }
  function meetProfileLink(record) {
    const link = element('a', athleteName(record), 'athlete athlete-link');
    link.href = '#athlete=' + encodeURIComponent(athleteKey(record));
    link.title = tr('查看' + record.name + '的比赛成绩', 'View results for ' + athleteName(record, 'en'));
    link.addEventListener('click', event => {
      if (!plainClick(event)) return;
      event.preventDefault();
      saveMeetPosition(record.record_id);
      window.IPFcnNavigation.pushState({fromMeet: location.hash}, '', link.href);
      showRoute();
    });
    return link;
  }
  function meetSearchLink(record) {
    const key = athleteKey(record);
    const rows = currentMeet.byAthlete.get(key);
    const inSelection = rows.some(row => matchesFilters(row, meetFilters) && matchesDivision(row));
    const link = element('a', athleteName(record), 'athlete athlete-link');
    link.href = meetHash(key, !inSelection);
    link.addEventListener('click', event => {
      if (!plainClick(event)) return;
      event.preventDefault();
      if (!selectedAthlete) {
        saveMeetPosition(record.record_id, meetSearchInput.value);
        window.IPFcnNavigation.pushState({meetOrigin: history.state?.meetOrigin, backToAll: location.hash}, '', link.href);
      } else {
        window.IPFcnNavigation.replaceState({...history.state, meetPosition: null}, '', link.href);
      }
      showRoute();
    });
    return link;
  }
  function matchesDivision(row) {
    return !meetFilters.divisions.length || recordPlaces(row).some(p => meetFilters.divisions.includes(p.division));
  }
  function prepareMeet(id, rows) {
    meetLiftPlaces.clear();
    const athletes = new Map();
    const byRecord = new Map();
    for (const row of rows) {
      const key = athleteKey(row);
      if (!athletes.has(key)) athletes.set(key, []);
      athletes.get(key).push(row);
      byRecord.set(row.record_id, row);
    }
    currentMeet = {id, rows, byAthlete: athletes, byRecord};
    meetLimits.genders = limits.genders.filter(gender => rows.some(row => row.gender === gender));
    meetLimits.classes = [...new Set(rows.map(row => row.weight_class).filter(Boolean))].sort((a, b) => numericClass(a) - numericClass(b));
    meetLimits.divisions = divisionsForRows(rows);
    meetPanel.classesByGender = new Map(meetLimits.genders.map(gender => [gender,
      meetLimits.classes.filter(value => rows.some(row => row.gender === gender && row.weight_class === value))]));
    meetSearchIndex = [...athletes.values()].map(records => {
      const classes = meetLimits.classes.filter(value => records.some(row => row.weight_class === value));
      return athleteSearchEntry(records[0], classes, records.flatMap(row => row.alternate_names || []));
    });
  }
  let disposeMeetCharts = null;
  function clearMeetCharts() {
    disposeMeetCharts?.();
    disposeMeetCharts = null;
  }
  function renderMeet() {
    clearMeetCharts();
    setMode(meetFilters.sort, meetFilters.discipline);
    // The ranking engine normally chooses a career best. Here every distinct performance is eligible.
    const ranked = rankResults(currentMeet.rows, meetFilters, true);
    const groups = ranked.map(group => {
      const performances = group.rows;
      return {...group, classRows: performances, rows: performances.filter(row => !selectedAthlete || athleteKey(row) === selectedAthlete)};
    }).filter(group => group.rows.length);
    const teamColumns = currentMeet.rows[0].meet_type === 'international' ? ['team'] : [];
    const keys = ['rank', 'name', ...teamColumns, 'class_place', 'weight_class', 'bodyweight', 'squat', 'bench', 'deadlift', 'total', 'gl']
      .filter(key => shownColumn(key, meetFilters.discipline) && (!isClassSort(meetFilters.sort) || key !== 'weight_class'));
    const classCharts = [];
    const fragment = tableSections(groups, keys, true, isClassSort(meetFilters.sort) ? classCharts : null);
    if (!groups.length) {
      const box = element('div', undefined, 'empty');
      box.append(element('p', tr('没有符合当前筛选条件的成绩', 'No results match these filters.')));
      const reset = element('button', tr('清除本场筛选', 'Clear meet filters')); reset.type = 'button';
      reset.addEventListener('click', () => {
        const person = currentMeet.byAthlete.has(selectedAthlete) ? selectedAthlete : '';
        window.IPFcnNavigation.replaceState({...history.state, meetPosition: null}, '', meetHash(person, true));
        showRoute();
      });
      box.append(reset); fragment.append(box);
    }
    const glHost = element('div');
    fragment.append(glHost);
    meetSections.replaceChildren(fragment);
    disposeMeetCharts = window.IPFcnRecords.renderMeet({language,
      metric: meetFilters.discipline === 'B' ? 'bench' : rankingMetric(meetFilters.sort),
      classCharts, glChart: {host: glHost, rows: currentMeet.rows}});
    document.getElementById('meet-athlete-filter').hidden = !selectedAthlete;
    const selected = currentMeet.byAthlete.get(selectedAthlete)?.[0];
    document.getElementById('meet-selected-name').textContent = selectedAthlete ? (selected ? athleteName(selected) : tr('未找到本场运动员', 'Athlete not found in this meet')) : '';
    if (selectedAthlete && selected && athleteNotes.has(athleteKey(selected))) {
      const label = document.getElementById('meet-selected-name');
      label.replaceChildren(withAthleteNote(selected, element('span', label.textContent)));
    }
    clearAthlete.href = meetHash();
    const count = groups.reduce((n, group) => n + group.rows.length, 0);
    const metric = rankingMetric(meetFilters.sort);
    document.getElementById('meet-result-status').textContent = tr(`本场${fields[metric][0]}排名，${count}条结果`,
      `${count} results in this meet ranked by ${metricNamesEn[metric]}`);
  }
  function setBackLink(link, hash, label, english) {
    link.href = hash || '#';
    const destinations = {'RECORDS & DISTRIBUTIONS': 'records and distributions', 'RANKINGS': 'rankings', 'ATHLETE ARCHIVE': 'athlete profile', 'MEET RESULTS': 'meet results'};
    link.replaceChildren(document.createTextNode('← ' + tr(label, 'Back to ' + destinations[english]) + ' '));
    if (language === 'zh') link.append(element('small', english));
  }
  function showMeet(hash, translating) {
    const id = hash.get('meet');
    const rows = activeMeetRows;
    const heading = document.getElementById('page-heading');
    const sub = document.getElementById('page-subtitle');
    rankingView.hidden = true; athleteView.hidden = true; meetView.hidden = false;
    meetForm.hidden = !rows;
    meetForm.previousElementSibling.hidden = !rows;
    const origin = history.state?.meetOrigin;
    const fromRecords = history.state?.fromRecords;
    setBackLink(meetBack, origin || fromRecords, origin ? '返回运动员档案' : fromRecords ? '返回纪录与分布' : '返回排行榜',
      origin ? 'ATHLETE ARCHIVE' : fromRecords ? 'RECORDS & DISTRIBUTIONS' : 'RANKINGS');
    if (!rows) {
      currentMeet = null;
      heading.textContent = tr('未找到该赛事', 'Competition not found'); sub.textContent = 'COMPETITION RESULTS';
      document.title = heading.textContent + ' · IPFcn';
      document.getElementById('mode-zh').textContent = tr('赛事成绩', 'Meet Results');
      document.getElementById('mode-en').textContent = 'MEET RESULTS';
      meetLocation.textContent = '';
      meetDate.textContent = '';
      document.getElementById('meet-athlete-filter').hidden = true;
      meetSections.replaceChildren(); return;
    }
    meetFilters.discipline = resultDiscipline(rows[0]);
    if (currentMeet?.rows !== rows) prepareMeet(id, rows);
    for (const [key, parameter] of Object.entries(meetParams)) {
      const requested = hash.getAll(parameter).map(value => key === 'classes' && value === '72' ? '76' : value);
      meetFilters[key] = meetLimits[key].filter(value => requested.includes(value));
    }
    meetPanel.manualGenders = [...meetFilters.genders];
    meetFilters.sort = restoreSort(hash.get('sort'), meetFilters.discipline);
    meetPanel.populate();
    meetFilters.genders = meetPanel.gendersForClasses();
    updateFilter(meetForm.querySelector('[data-key=genders]'), meetFilters);
    selectedAthlete = hash.get('athlete') || '';
    if (hash.has('class') && (meetFilters.sort === 'gl' || hash.getAll('class').includes('72'))) {
      window.IPFcnNavigation.replaceState(history.state, '', meetHash(selectedAthlete));
    }
    const record = rows[0];
    heading.textContent = meetTitle(record);
    sub.textContent = meetTitle(record, 'en');
    document.title = meetTitle(record) + ' · IPFcn';
    const meet = byMeet.get(id);
    meetLocation.textContent = meetVenue(meet);
    meetDate.textContent = meetPeriod(meet);
    const media = meetMediaLink(meet);
    if (media) meetDate.append(' · ', media);
    if (selectedAthlete) setBackLink(meetBack, meetHash(), '返回本场比赛', 'MEET RESULTS');
    renderMeet();
    if (translating) return;
    const saved = history.state?.meetPosition;
    for (const detail of meetForm.querySelectorAll('details[open]')) detail.open = false;
    meetSearchInput.value = saved?.search || '';
    focusHeading();
    if (saved) {
      meetSections.querySelectorAll('.table-scroll').forEach((region, i) => { region.scrollLeft = saved.scrollLeft[i] || 0; });
      if (saved.search) meetSearchInput.focus({preventScroll: true});
      else [...meetSections.querySelectorAll('tr[data-record]')].find(row => row.dataset.record === saved.record)?.querySelector('.athlete')?.focus({preventScroll: true});
    }
    window.scrollTo(0, saved?.scrollY || 0);
  }
  function focusHeading() {
    const heading = document.getElementById('page-heading');
    heading.tabIndex = -1; heading.focus({preventScroll: true});
  }
  function homeHref(discipline) {
    const params = new URLSearchParams();
    if (discipline === 'B') params.set('discipline', 'B');
    const sort = discipline === filters.discipline ? filters.sort : restoreSort(null, discipline);
    setSortParam(params, sort, discipline);
    return '#' + params;
  }
  const recordsHref = discipline => discipline === 'B' ? '#records&discipline=B' : '#records';
  function meetProjectHref(discipline) {
    const params = new URLSearchParams(meetHash(selectedAthlete).slice(1));
    if (discipline === 'B') params.set('discipline', 'B'); else params.delete('discipline');
    if (meetFilters.discipline !== discipline) {
      params.delete('sort');
    }
    if (selectedAthlete && !currentMeet.byAthlete.get(selectedAthlete)?.some(row =>
      (row.meet_disciplines || [resultDiscipline(row)]).includes(discipline))) params.delete('athlete');
    return '#' + params;
  }
  function syncNavigation(view, discipline) {
    const isMeet = view === 'meet' && !!currentMeet;
    for (const link of projectNav.querySelectorAll('a')) {
      const project = link.dataset.project;
      const active = project ? (view === 'home' || isMeet) && project === discipline : view === 'records';
      const available = !project || !isMeet || byMeet.get(currentMeet.id).disciplines.includes(project);
      if (active) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
      if (available) {
        link.href = project ? isMeet ? meetProjectHref(project) : homeHref(project) : recordsHref(discipline);
        link.removeAttribute('aria-disabled');
      } else {
        link.removeAttribute('href'); link.setAttribute('aria-disabled', 'true');
      }
    }
  }
  function saveRecordsPosition(link) {
    window.IPFcnNavigation.replaceState({...history.state, recordsPosition: {scrollY: window.scrollY, href: link?.hash || ''}}, '');
  }
  projectNav.addEventListener('click', event => {
    const link = event.target.closest('a');
    if (!link || !link.hasAttribute('href') || !plainClick(event)) return;
    event.preventDefault();
    if (link.getAttribute('aria-current') === 'page') return;
    const fromHome = !rankingView.hidden;
    if (fromHome) saveRankingPosition(null, link.id);
    if (!recordsView.hidden) saveRecordsPosition();
    if (!meetView.hidden && currentMeet && link.dataset.project) {
      window.IPFcnNavigation.replaceState({...history.state, meetPosition: null}, '', link.href);
    } else {
      window.IPFcnNavigation.pushState(null, '', link.href);
    }
    showRoute(false, fromHome && link.id === 'nav-records');
  });

  let chartState = null;
  let analytics;
  function showRecords(hash, translating, applyRankingSelection) {
    rankingView.hidden = true; athleteView.hidden = true; meetView.hidden = true;
    const discipline = hash.get('discipline') === 'B' ? 'B' : 'SBD';
    recordsSelect.value = discipline;
    syncNavigation('records', discipline);
    const title = tr('纪录与分布', 'Records & Distributions');
    document.getElementById('page-heading').textContent = title;
    document.getElementById('page-subtitle').textContent = 'RECORDS & DISTRIBUTIONS';
    document.title = title + ' · IPFcn';
    if (applyRankingSelection || chartState?.discipline !== discipline || chartState?.language !== language) {
      window.IPFcnRecords.render(recordsContent, {
        analytics, loadAnalyticsYear: store.analyticsYear, language, discipline, athleteName, applyRankingSelection,
        withAthleteNote, meetName: meetTitle, recordFederations: catalog.recordFederations,
        athleteHref: r => r.has_profile ? '#athlete=' + encodeURIComponent(athleteKey(r)) : null,
        meetHref: r => byMeet.has(r.meet_id) ? '#' + new URLSearchParams(
          resultDiscipline(r) === 'B' ? {meet:r.meet_id, discipline:'B'} : {meet:r.meet_id}) : null,
        genderFilter: filters.genders.length === 1 ? filters.genders[0] : '',
        classFilter: filters.classes.length === 1 ? filters.classes[0] : ''
      });
      chartState = {language, discipline};
    }
    if (translating) return;
    const position = history.state?.recordsPosition;
    const link = position?.href && [...recordsContent.querySelectorAll('a[href]')].find(a => a.hash === position.href);
    if (link) link.focus({preventScroll: true}); else focusHeading();
    window.scrollTo(0, position?.scrollY || 0);
  }
  recordsSelect.addEventListener('change', () => {
    saveRecordsPosition();
    window.IPFcnNavigation.pushState(null, '', recordsHref(recordsSelect.value));
    showRoute();
    recordsSelect.focus({preventScroll: true});
  });
  recordsContent.addEventListener('click', event => {
    const link = event.target.closest('a[href]');
    if (!link || !plainClick(event) || !/^#(athlete|meet)=/.test(link.getAttribute('href'))) return;
    event.preventDefault();
    saveRecordsPosition(link);
    window.IPFcnNavigation.pushState({fromRecords: location.hash}, '', link.href);
    showRoute();
  });

  function showError(error, retry) {
    const box = element('div', undefined, 'empty');
    const button = element('button', tr('重试', 'Retry'));
    box.setAttribute('role', 'alert');
    box.append(element('p', tr('成绩暂时无法加载。', 'Results could not be loaded.')), button);
    button.addEventListener('click', retry, {once: true});
    const view = [recordsView, meetView, athleteView, rankingView].find(node => !node.hidden);
    (view || rankingView).prepend(box);
    box.dataset.loadError = '';
    delete root.dataset.languagePending;
    console.error(error);
  }
  function homeData(discipline, prefs, expanded) {
    const meetType = prefs.meetTypes?.length === 1 ? prefs.meetTypes[0] : undefined;
    const preview = prefs.sort === 'gl' && !prefs.years?.length &&
      !prefs.divisions?.length && !expanded;
    if (preview) return store.preview(discipline, meetType);
    return store.ranks(discipline, prefs.years || [], meetType).then(rows => ({rows, counts: null}));
  }
  async function refreshHomeResults() {
    const version = ++routeVersion;
    document.querySelector('[data-load-error]')?.remove();
    refreshMeetSelect();
    try {
      const result = await homeData(filters.discipline, filters, listAll.size);
      if (version !== routeVersion) return;
      rankRows = result.rows; rankCounts = result.counts;
      render();
    } catch (error) {
      if (version === routeVersion) showError(error, refreshHomeResults);
    }
  }
  const meetViews = new WeakMap();
  function meetViewRows(rows) {
    if (!rows) return;
    if (!meetViews.has(rows)) meetViews.set(rows, rows.map(row => {
      const entered = row.placement_weight_class || row.weight_class;
      const displayed = rankingWeightClass(row.gender, entered, true);
      return entered === displayed && row.weight_class === displayed ? row : {...row, weight_class: displayed, placement_weight_class: entered};
    }));
    return meetViews.get(rows);
  }
  async function showRoute(translating = false, applyRankingSelection = false) {
    const version = ++routeVersion;
    requestedHref = location.href;
    document.querySelector('[data-load-error]')?.remove();
    let hash = new URLSearchParams(location.hash.slice(1));
    closeAthleteNote();
    let homeProject, homeSort;
    clearMeetCharts();
    const previous = hash.get('athlete');
    if (previous && Object.hasOwn(catalog.previousAthleteIds, previous)) {
      hash.set('athlete', catalog.previousAthleteIds[previous]);
      window.IPFcnNavigation.replaceState(history.state, '', '#' + hash.toString());
      requestedHref = location.href;
    }
    try {
      if (hash.has('records')) {
        const discipline = hash.get('discipline') === 'B' ? 'B' : 'SBD';
        const [index] = await Promise.all([store.analytics(discipline), store.charts()]);
        if (version !== routeVersion) return;
        analytics = index;
      } else if (hash.has('meet')) {
        const id = hash.get('meet');
        const discipline = store.disciplineFor(id, hash.get('discipline') || 'SBD');
        const [rows] = await Promise.all([store.meetRows(id, discipline), discipline && store.charts()]);
        if (version !== routeVersion) return;
        activeMeetRows = meetViewRows(rows);
      } else if (hash.has('athlete')) {
        const archive = await store.archive(hash.get('athlete'));
        if (version !== routeVersion) return;
        if (archive.foreign) {
          const origin = new URLSearchParams((history.state?.fromMeet || '').replace(/^#/, ''));
          window.IPFcnNavigation.replaceState(null, '', '#' + (byMeet.has(origin.get('meet')) ? origin : ''));
          return showRoute(translating);
        }
        archiveRows = archive.rows;
      } else {
        const saved = translating ? null : history.state?.ranking;
        homeProject = hash.get('discipline') === 'B' || (!hash.has('discipline') && saved?.filters.discipline === 'B') ? 'B' : 'SBD';
        const prefs = {...(saved?.filters || filters)};
        homeSort = restoreSort(hash.get('sort') ?? (saved?.filters.discipline === homeProject ? saved.filters.sort : null), homeProject);
        prefs.sort = homeSort;
        const [scope, result] = await Promise.all([store.scopes(), homeData(homeProject, prefs, saved ? saved.expanded.length : listAll.size)]);
        if (version !== routeVersion) return;
        initHomeFilters(scope);
        rankRows = result.rows; rankCounts = result.counts;
      }
    } catch (error) {
      if (version === routeVersion) showError(error, () => showRoute(translating, applyRankingSelection));
      return;
    }
    const nextView = hash.has('records') ? 'records' : hash.has('meet') ? 'meet' : hash.has('athlete') ? 'athlete' : 'home';
    const previousView = document.body.dataset.view;
    if (previousView && previousView !== nextView) {
      if (previousView === 'home') {
        sections.replaceChildren();
        rankRows = [];
        rankCounts = null;
        siteSearch.release();
        homeEntries = undefined;
      } else if (previousView === 'meet') {
        meetSections.replaceChildren();
        currentMeet = null;
        activeMeetRows = undefined;
        meetSearchIndex = [];
        meetLiftPlaces.clear();
        meetSearch.release();
      } else if (previousView === 'athlete') {
        archiveRecords.replaceChildren();
        archiveRows = undefined;
      } else if (previousView === 'records') {
        window.IPFcnRecords.release(recordsContent);
        analytics = chartState = null;
      }
    }
    document.body.dataset.view = nextView;
    window.IPFcnBranding();
    siteSearch.close(); meetSearch.close();
    recordsView.hidden = !hash.has('records');
    modeBlock.hidden = !recordsView.hidden;
    if (!recordsView.hidden) { showRecords(hash, translating, applyRankingSelection); return; }
    if (hash.has('meet')) {
      showMeet(hash, translating);
      syncNavigation('meet', meetFilters.discipline);
      return;
    }
    meetView.hidden = true;
    if (hash.has('athlete')) {
      rankingView.hidden = true;
      athleteView.hidden = false;
      const parent = history.state?.fromMeet;
      const fromRecords = history.state?.fromRecords;
      setBackLink(archiveBack, parent || fromRecords, parent ? '返回本场比赛' : fromRecords ? '返回纪录与分布' : '返回排行榜',
        parent ? 'MEET RESULTS' : fromRecords ? 'RECORDS & DISTRIBUTIONS' : 'RANKINGS');
      const origin = new URLSearchParams((parent || fromRecords || '').replace(/^#/, ''));
      syncNavigation('athlete', parent || fromRecords ? origin.get('discipline') || 'SBD' : filters.discipline);
      buildArchive(hash.get('athlete'));
      if (translating) return;
      const saved = history.state?.archivePosition;
      focusHeading();
      if (saved) {
        const row = [...archiveRecords.querySelectorAll('tr[data-record]')].find(item => item.dataset.record === saved.record);
        if (row) {
          row.closest('.table-scroll').scrollLeft = saved.scrollLeft;
          row.querySelector('.meet-link')?.focus({preventScroll: true});
        }
      }
      window.scrollTo(0, saved?.scrollY || 0);
      return;
    }
    const saved = translating ? null : history.state?.ranking;
    if (saved) {
      Object.assign(filters, {meetTypes: [], divisions: [], discipline: 'SBD'}, saved.filters);
      filters.classes = [...new Set(filters.classes.map(c => ({43: '47', 53: '59', 72: '76'}[c] || c)))];
      rankingPanel.manualGenders = saved.manualGenders ?? saved.filters.genders;
      listAll.clear();
      saved.expanded.forEach(id => listAll.add(id));
    }
    filters.sort = homeSort;
    filters.discipline = homeProject;
    rankingPanel.sync();
    filters.genders = rankingPanel.gendersForClasses();
    updateFilter(form.querySelector('[data-key=genders]'), filters);
    syncNavigation('home', homeProject);
    document.getElementById('page-heading').textContent = tr(rankingTitle, 'IPFcn Competition Results');
    document.getElementById('page-subtitle').textContent = rankingSubtitle;
    document.title = tr(rankingTitle, 'IPFcn Competition Results');
    athleteView.hidden = true; rankingView.hidden = false;
    refreshMeetSelect();
    render();
    if (translating) return;
    if (saved) {
      sections.querySelectorAll('.table-scroll').forEach((region, i) => { region.scrollLeft = saved.scrollRegions[i] || 0; });
      if (saved.focusControl?.startsWith('nav-')) {
        document.getElementById(saved.focusControl)?.focus({preventScroll: true});
      } else if (saved.focusControl === 'meet-select') {
        searchInput.value = saved.search || '';
        meetPicker.open = false;
        meetSelect.focus({preventScroll: true});
      } else if (saved.search) {
        searchInput.value = saved.search;
        searchInput.focus({preventScroll: true});
      } else {
        for (const row of sections.querySelectorAll('tr[data-record]')) {
          if (row.dataset.record === saved.focus) { row.querySelector('.athlete').focus({preventScroll: true}); break; }
        }
      }
      window.scrollTo(0, saved.scrollY);
    } else {
      window.scrollTo(0, 0);
    }
  }

  archiveBack.addEventListener('click', event => {
    if (!plainClick(event)) return;
    event.preventDefault();
    if (history.state?.fromRankings || history.state?.fromMeet || history.state?.fromRecords) { history.back(); return; }
    window.IPFcnNavigation.replaceState(null, '', location.pathname + location.search);
    showRoute();
  });
  function clearMeetAthlete(event) {
    if (!plainClick(event)) return;
    event.preventDefault();
    if (history.state?.backToAll) { history.back(); return; }
    window.IPFcnNavigation.replaceState(null, '', meetHash());
    showRoute();
  }
  clearAthlete.addEventListener('click', clearMeetAthlete);
  meetBack.addEventListener('click', event => {
    if (!plainClick(event)) return;
    if (currentMeet && selectedAthlete) { clearMeetAthlete(event); return; }
    event.preventDefault();
    if (history.state?.meetOrigin || history.state?.fromRankings || history.state?.fromRecords) { history.back(); return; }
    window.IPFcnNavigation.replaceState(null, '', location.pathname + location.search);
    showRoute();
  });
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  function restoreHistoryRoute() {
    const url = new URL(location.href);
    if (url.searchParams.has('lang') && url.searchParams.get('lang') !== language) {
      url.searchParams.set('lang', language);
      window.IPFcnNavigation.replaceState(history.state, '', url);
    }
    showRoute();
  }
  window.addEventListener('popstate', restoreHistoryRoute);
  window.addEventListener('hashchange', () => {
    if (requestedHref !== location.href) restoreHistoryRoute();
  });
  const rankingPanel = setupFilterPanel(form, filters, limits, new Map(), () => scopes.filter(meetsHomeScope), () => {
    const hash = homeHref(filters.discipline);
    if ((location.hash || '#') !== hash) window.IPFcnNavigation.replaceState(history.state, '', hash);
    listAll.clear();
    syncNavigation('home', filters.discipline);
    refreshHomeResults();
  });
  const meetPanel = setupFilterPanel(meetForm, meetFilters, meetLimits, new Map(), () => [], () => {
    window.IPFcnNavigation.replaceState({...history.state, meetPosition: null}, '', meetHash(selectedAthlete));
    if (selectedAthlete) setBackLink(meetBack, meetHash(), '返回本场比赛', 'MEET RESULTS');
    renderMeet();
    syncNavigation('meet', meetFilters.discipline);
  });
  let homeEntries;
  async function homeSearchEntries() {
    if (!homeEntries) {
      const entries = await store.search();
      homeEntries ??= [...entries.map(({record, classes, aliases}) => athleteSearchEntry(record, classes, aliases)), ...indexMeets()];
    }
    return homeEntries;
  }
  const siteSearch = setupSearch(searchInput, searchMatches, searchStatus, homeSearchEntries, row => createAthleteLink(row, true), true);
  const meetSearch = setupSearch(meetSearchInput, document.getElementById('meet-athlete-matches'),
    document.getElementById('meet-search-status'), () => meetSearchIndex, meetSearchLink);
  translatePage();
  meetSelect.addEventListener('click', event => {
    if (!meetChoices.childElementCount) event.preventDefault();
  });
  document.addEventListener('click', event => {
    if (meetPicker.open && !meetPicker.contains(event.target)) meetPicker.open = false;
  });
  meetPicker.addEventListener('focusout', event => {
    if (event.relatedTarget && !meetPicker.contains(event.relatedTarget)) meetPicker.open = false;
  });
  meetPicker.addEventListener('keydown', event => {
    if (event.key === 'Escape' && meetPicker.open) {
      event.preventDefault();
      meetPicker.open = false;
      meetSelect.focus();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || !meetChoices.childElementCount) return;
    event.preventDefault();
    meetPicker.open = true;
    const links = [...meetChoices.querySelectorAll('.meet-search-link')];
    const index = links.indexOf(event.target.closest('.meet-choice')?.firstElementChild);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? links.length - 1 : index + (event.key === 'ArrowUp' ? -1 : 1);
    links[Math.max(0, Math.min(next, links.length - 1))].focus();
  });
  languageSelect.addEventListener('change', async () => {
    language = languageSelect.value === 'en' ? 'en' : 'zh';
    const url = new URL(location.href);
    url.searchParams.set('lang', language);
    window.IPFcnNavigation.replaceState(history.state, '', url);
    try { localStorage.setItem('ipfcn_result.language', language); } catch {}
    const view = [rankingView, athleteView, meetView, recordsView].find(node => !node.hidden);
    const scrollY = window.scrollY;
    const offsets = [...view.querySelectorAll('.table-scroll')].map(node => node.scrollLeft);
    const siteMatchesOpen = !searchMatches.hidden;
    const meetMatchesOpen = !document.getElementById('meet-athlete-matches').hidden;
    translatePage();
    if (rankingPanelReady) rankingPanel.populate();
    await showRoute(true);
    if (siteMatchesOpen && !rankingView.hidden) siteSearch.refresh();
    if (meetMatchesOpen && !meetView.hidden) meetSearch.refresh();
    view.querySelectorAll('.table-scroll').forEach((node, i) => { node.scrollLeft = offsets[i] || 0; });
    window.scrollTo(0, scrollY);
  });
  await showRoute();
  root.dataset.resultsReady = 'true';
  delete root.dataset.languagePending;
})();
