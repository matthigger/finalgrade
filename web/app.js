/* The page is a thin shell around finalgrade.web: it picks files, shows what
 * python says about them, and offers the results as downloads.
 *
 * Every decision about grading lives in python, so the browser and the command
 * line cannot disagree.  Nothing here uploads anything -- the only fetches in
 * this file load python itself and the wheel next to this page.
 *
 * state.yaml is the policy file, and the single source of truth.  Widgets hold
 * no state of their own: each one edits that text (through python's round-trip
 * yaml, so comments and anything with no widget survive) and then the page is
 * redrawn from it.  Nothing on screen can disagree with the document that
 * grading actually reads.
 */

const PYODIDE = 'https://cdn.jsdelivr.net/pyodide/v0.28.3/full/';

// pyodide already ships these, so the only download that is ours is a 45k
// pure-python wheel
const PKG = ['pandas', 'numpy', 'ruamel-yaml', 'micropip'];

// 30 across 0-100% puts an edge every 3⅓ points
const N_BIN = 30;

const $ = (id) => document.getElementById(id);

const state = {
  py: null,
  api: null,
  seed: null,
  yaml: '',
  // the policy as it exists in a file the reader has -- set when one is
  // loaded, and again when one is saved.  what the exit guard measures
  // against, and null until there has been a file at all
  savedYaml: null,
  // the policy as this page first wrote it, before any editing.  an untouched
  // seed is worth nothing, so it is the one unsaved document not worth
  // stopping anybody over on the way out
  seedYaml: null,
  // something the page did that the check cannot say, kept across redraws
  // until the reader has dealt with it
  notice: null,
  csv: null,
  name: null,
  // PRIVATE because it names students.  the page writes this name, so it
  // is the page's job to make handing the wrong file out hard to do by
  // accident: policy_PUBLIC.yaml is the one for the class
  policyName: 'policy_PRIVATE.yaml',
  // a canvas gradebook kept aside to merge grades back into, when the file
  // being graded isn't itself one
  canvasText: null,
  canvasName: null,
  assList: [],
  studentList: [],
  catHintList: [],
  // the sections this gradebook names, which the banner form asks a CRN for
  sectionList: [],
  // the sections the banner form was last built for, so a redraw leaves the
  // CRNs already typed into it alone
  bannerKey: null,
  form: null,
  grades: null,
  // last mean seen per student, so an edit can show what it moved
  meanSeen: {},
  // which folds the reader has opened, by data-fold key.  an edit redraws
  // the markup they live in, and a log that shuts itself the moment you
  // change the thing it explains is a log you cannot read while working.
  // the computation log starts open: how a grade was reached is the question
  // the grade provokes, so it is not something to go looking for
  fold: { audit: true },
  view: 'total',
  mode: 'final',
  // which export the panel is showing the inputs for
  exportMode: 'grades',
  seq: 0,
  // the one student this page is about, when the gradebook holds one -- a
  // student looking at their own grade rather than a course looking at
  // itself.  null for a class
  solo: null,
  // scores a student has entered, by assignment name.  the file itself is
  // never edited: it is rewritten from these every time, so an answer is
  // taken back out by deleting it rather than by undoing anything
  whatIf: {},
  // days late, by assignment name.  its own answer rather than something
  // read off a score: when a score was handed in is not something the score
  // says, and guessing would move a penalty the student never mentioned
  whatIfDay: {},
  // true when the gradebook is a sheet made from the policy rather than a
  // file anybody exported.  the page has no scores until they are typed, so
  // it must not read an empty sheet as a term of zeros
  sheet: false,
  // the csv the grades are computed from: the one that was loaded, with
  // those entries written in.  the same string when there are none
  csvGraded: null,
  // a student's scores as they last existed in a file: the sheet as it was
  // loaded, then whatever was last saved.  what "unsaved scores" measures
  savedCsv: null,
  // the policy versions before and after the one in force, oldest first,
  // each {yaml, name}.  every edit is a whole new document, so going back is
  // swapping one in rather than reversing anything
  undoList: [],
  redoList: [],
  // whether the reader has opened the intro and drop box back up after a
  // file folded them away
  headOpen: false,
  // where a student's typing is kept in this browser, keyed by the posted
  // policy it was typed against, and that policy's text.  null for a class
  studentKey: null,
  studentBase: null,
  // whether the last write to that storage took: false where the browser
  // keeps nothing, so the page can say the file is the only copy
  stored: false,
  // a sheet's two steps: 'input' (paste or start by hand) and 'results'
  step: 'input',
  // what the last gradescope paste did (import_gradescope's result), kept
  // with the scores so a returning student's bar still says where they
  // came from.  null when they were typed by hand
  gsLast: null,
  // whether the paste box is open again on the results step, and whether
  // the bar's details are showing
  gsOpen: false,
  gsDetail: false,
};

/* how many versions undo keeps: an afternoon of clicking, and each one is a
 * few kilobytes */
const HIST_MAX = 200;

const NEED_POLICY = 'This is one student\'s row, so it is being read as ' +
  'your own grade. It needs the policy.yaml your instructor gave you as ' +
  'well — without it there is no course policy to apply, and the default ' +
  'one is not yours.';

/* What a student's sheet is called.  It is a gradebook of one student, so
 * one dropped in is still read as their own grade, though the page no longer
 * offers it: what they type is kept in the browser instead. */
const SHEET_NAME = 'you.csv';

/* The name the package writes it under, so that the page and the command line
 * hand a reader the same filename. */
const NAME_PUBLIC = 'policy_PUBLIC.yaml';

/* ------------------------------------------------------------------ boot */

async function boot() {
  const msg = $('boot-msg');
  try {
    // before anything expensive: a stale page would download 15 MB and then
    // reload and do it again
    if (await checkFresh()) return;
    tidyUrl();
    showBuild();

    msg.textContent = 'downloading python…';
    const { loadPyodide } = await import(PYODIDE + 'pyodide.mjs');
    state.py = await loadPyodide({ indexURL: PYODIDE });

    msg.textContent = 'downloading pandas…';
    await state.py.loadPackage(PKG);

    msg.textContent = 'installing finalgrade…';
    const wheelList = await findWheels();
    await state.py.runPythonAsync(`
import micropip
await micropip.install(${JSON.stringify(wheelList)}, deps=False)
`);

    state.api = state.py.pyimport('finalgrade.web');
    state.seed = state.py.pyimport('finalgrade.seed');

    $('boot').hidden = true;
    markReady();
  } catch (err) {
    // a file waiting on python is not going to open after all, and the box
    // below says why
    $('pick-error').hidden = true;
    $('boot').innerHTML =
      '<p class="error"><strong>Could not start python.</strong> ' +
      escapeHtml(String(err && err.message ? err.message : err)) + '</p>' +
      '<p class="hint">This page needs a browser with WebAssembly, and a ' +
      'network connection the first time it loads.</p>';
  }
  if (state.api) await openStudentLink();
}

/* Wheel filenames carry versions, so they are written at build time into
 * wheel.json rather than guessed here.  'vendor' holds the pure-python
 * packages pyodide doesn't ship (openpyxl, for the banner xlsx), served from
 * this site rather than pypi so the page owes nothing to the network once
 * it has loaded. */
/* Whether this page is the page that was built, and a reload if it isn't.
 *
 * app.js and style.css are fetched with a hash of themselves in the query,
 * so a new build is never taken from cache.  index.html is not: its name
 * never changes, so a browser holding yesterday's copy asks for yesterday's
 * app.js by name and gets it, cache-bust and all -- the fix ships and never
 * arrives.  That is a bug that presents as every other bug, since the code
 * running is not the code written.
 *
 * wheel.json is small, fetched already, and records what the build stamped
 * into index.html.  If the running page disagrees with it, the html is
 * stale; reloading through a url the cache has never seen gets the real
 * one.  Once only -- a reload that doesn't take must not become a loop.
 *
 * Returns:
 *   (bool) true when a reload is on its way and boot should stop
 */
const FRESH_KEY = 'finalgrade.reloaded';

async function checkFresh() {
  let want;
  try {
    const res = await fetch('wheel.json', { cache: 'no-store' });
    want = ((await res.json()).stamp || {})['app.js'];
  } catch (err) {
    // offline, or a build too old to say: carry on with what we have
    return false;
  }
  if (!want) return false;

  const el = document.querySelector('script[src^="app.js"]');
  const have = el
    && new URL(el.getAttribute('src'), location.href).searchParams.get('v');
  if (have === want) return false;

  try {
    if (sessionStorage.getItem(FRESH_KEY) === want) return false;
    sessionStorage.setItem(FRESH_KEY, want);
  } catch (err) {
    // private mode with no storage: one reload is still better than none
  }

  const url = new URL(location.href);
  url.searchParams.set('v', want);
  location.replace(url.toString());
  return true;
}

/* Which commit is live, in the footer: "have you got the fix yet" is
 * otherwise unanswerable from the page.  BUILD comes from version.js, which
 * build.py stamps on a deploy; null means a local copy. */
function showBuild() {
  if (!BUILD) {
    $('build').textContent = 'local copy';
    return;
  }
  const when = new Date(BUILD.time).toLocaleString('en-US',
    { dateStyle: 'medium', timeStyle: 'short' });
  $('build').innerHTML = 'build <a href="https://github.com/matthigger/' +
    `finalgrade/commit/${BUILD.sha}">${BUILD.sha.slice(0, 7)}</a>, ${when}`;
}

/* the v= checkFresh adds is a cache-buster, not something to leave in the address
 * bar for the user to copy into an email */
function tidyUrl() {
  const url = new URL(location.href);
  if (!url.searchParams.has('v')) return;

  url.searchParams.delete('v');
  history.replaceState(null, '', url.toString());
}

async function findWheels() {
  const res = await fetch('wheel.json', { cache: 'no-cache' });
  if (!res.ok) throw new Error('no wheel.json — was the site built?');
  const { wheel, vendor } = await res.json();
  return [wheel, ...(vendor || [])].map(
    (p) => new URL(p, window.location.href).href);
}

/* --------------------------------------------------------- picking files */

function readText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read that file.'));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(file);
  });
}

function isYamlName(name) {
  return /\.(ya?ml)$/i.test(name);
}

/* Resolved once python is up.  A file dropped before then waits for it
 * rather than being turned away: the drop box is on screen from the start,
 * and the download takes long enough that using it early is the norm. */
let markReady;
const ready = new Promise((resolve) => (markReady = resolve));

/* Every file the page takes, in the order it was given.  Each gesture runs
 * after the last has finished, so two drops made while python loads cannot
 * interleave their files. */
let fileChain = Promise.resolve();

function afterReady(what, fn) {
  // caught, so one file that throws cannot stop every file after it
  fileChain = fileChain.then(async () => {
    if (!state.api) {
      showPickNote(`Python is still loading; ${what} will open as soon as ` +
        'it is ready.');
      await ready;
      $('pick-error').hidden = true;
    }
    return fn();
  }).catch((err) => showPickError(String(err && err.message || err)));
  return fileChain;
}

/* Dropping both files in one gesture is the natural thing to do, and the
 * order they arrive in belongs to the operating system rather than to the
 * reader.  A policy read before its gradebook has nothing to grade, so the
 * gradebook is applied first -- and each file is finished before the next is
 * started, because a FileReader that has merely been kicked off is a
 * gradebook that is not there yet.  Sorting the calls alone would not do it.
 *
 * A file that is refused stops the rest: a policy whose gradebook was turned
 * away would otherwise be read as a student's, with no gradebook beside it. */
function takeFileList(fileList) {
  // a saved gradescope page fills in the sheet the policy makes, so last
  const rank = (f) => isYamlName(f.name) + 2 * isHtmlName(f.name);
  const list = [...fileList].sort((a, b) => rank(a) - rank(b));
  const what = list.map((f) => f.name).join(' and ');
  return afterReady(what, () => takeNow(list));
}

async function takeNow(list) {
  $('pick-error').hidden = true;
  clearNotice();

  for (const file of list) {
    if (!okToRead(file)) return;

    let text;
    try {
      text = await readText(file);
    } catch (err) {
      return showPickError(err.message);
    }

    const ok = isHtmlName(file.name) ? importGradescopeFile(file.name, text)
      : isYamlName(file.name) ? useYaml(file.name, text)
        : useCsv(file.name, text);
    if (!ok) return;
  }
}

/* The kept-policy note answers the file before this one.  Left up beside a
 * refusal it reads as if the refused file had been kept. */
function clearNotice() {
  state.notice = null;
  const el = $('notice');
  if (el) el.remove();
}

/* A refused file, said with its own name, and that nothing was replaced --
 * which is the question a reader with an afternoon's work on screen has. */
function refuseFile(name, kind, error) {
  const had = kind === 'policy' ? !!state.yaml : !!state.csv;
  showPickError(`${name} was not loaded` +
    (had ? `, so your ${kind} is unchanged` : '') + `.\n${error}`);
  return false;
}

function okToRead(file) {
  if (file.size > 40e6) {
    showPickError('That file is over 40 MB, which is far larger than ' +
      'any gradebook — is it the right one?');
    return false;
  }
  return true;
}

function showPickError(text) {
  showPick(text, 'error');
}

function showPickNote(text) {
  showPick(text, 'note');
}

function showPick(text, kind) {
  const el = $('pick-error');
  el.textContent = text;
  el.className = `msg ${kind} pick-error`;
  el.hidden = false;
}

function useCsv(name, text, opt) {
  const sheet = !!(opt && opt.sheet);
  const info = toJs(state.api.load_csv(text, name));
  if (!info.ok) return refuseFile(name, 'gradebook', info.error);

  // a gradebook is the answer to every complaint the picker makes, and the
  // example links reach here without having gone past one
  $('pick-error').hidden = true;

  // a canvas gradebook arriving alongside a gradescope one is the file to
  // merge grades back into, not a replacement for what is being graded
  if (!sheet && state.csv && info.source === 'canvas'
      && !state.sourceIsCanvas) {
    state.canvasText = text;
    state.canvasName = name;
    drawFiles();
    drawExport();
    return true;
  }

  // re-exporting the gradebook is routine -- a regrade, a late submission,
  // one more assignment -- and seeding over the policy would throw away every
  // weight and waiver set so far, with nothing on the page to get them back.
  // the new numbers are what was asked for; the grading was not
  const keep = !sheet && !!state.yaml;

  state.csv = text;
  state.name = name;
  state.savedCsv = text;
  state.sheet = sheet;
  state.sourceIsCanvas = !sheet && info.source === 'canvas';
  // which format it was read as is not cosmetic: it decides whether late
  // penalties are available at all, so it belongs next to the filename.  a
  // sheet was exported by nobody, so it says what it is instead -- and it
  // counts the policy's assignments, having none of its own until they are
  // typed
  const nAss = (opt && opt.nAss) || 0;
  state.facts = sheet
    ? `${nAss} ${plural(nAss, 'assignment')} to fill in`
    : `${info.source}, ${info.n_student} ` +
      `${plural(info.n_student, 'student')}, ` +
      `${info.ass_list.length} ${plural(info.ass_list.length, 'assignment')}`;
  state.assList = info.ass_list;
  state.studentList = info.student_list;
  state.catHintList = info.cat_hint_list;
  state.sectionList = info.section_list;
  state.grades = null;

  // one student in the file is somebody looking at their own grade.  nothing
  // else tells the two apart and nothing else has to: an instructor's export
  // is their class, and a class is more than one person
  state.solo = info.n_student === 1 ? info.student_list[0].email : null;
  state.whatIf = {};
  state.whatIfDay = {};
  state.gsLast = null;
  state.gsOpen = false;
  state.step = sheet ? 'input' : 'results';
  // a student's log is there to look up, not to read first
  if (state.solo) state.fold = {};
  document.body.classList.toggle('solo', !!state.solo);

  // set both ways round: a class loaded after a student's sheet has to take
  // the headings back, or the page keeps calling a course "your grade"
  if (state.solo) {
    $('stud-h2').firstChild.nodeValue = 'your grade';
    // what to do is said over the boxes it is about, not over the total
    $('stud-sub').textContent = '';
  } else {
    $('stud-h2').firstChild.nodeValue = 'students ';
    $('stud-sub').textContent = 'grades, waivers, accommodations';
  }

  if (state.sourceIsCanvas) {
    state.canvasText = text;
    state.canvasName = name;
  }

  drawRoster();

  if (keep && state.solo) {
    state.notice = 'Your policy was kept — these grades replaced the last ' +
      'ones, and the policy you loaded still applies to them.';
  } else if (keep) {
    // no need to warn about work the policy does not weigh: grading warns
    // about that by name, and only when there is some
    state.notice = 'Your policy was kept — this gradebook replaced the last ' +
      'one.';
  } else if (sheet) {
    state.notice = null;
  } else if (state.solo) {
    // a policy written for this one row would grade by whatever the points
    // happen to be, which is not the course's policy and would answer a
    // question nobody asked.  the file that says what counts has to arrive
    setYaml('');
    clearHistory();
    state.seedYaml = null;
    state.seedCat = null;
    state.savedYaml = null;
    state.notice = null;
  } else {
    seedPolicy();
  }

  $('work').hidden = false;
  refresh();
  return true;
}

/* A policy that knows this course's assignments, and the one document the
 * page is allowed to write without being asked.  Recorded as the seed so the
 * exit guard can tell it apart from work: nobody has lost anything yet.
 *
 * Its categories are guesses, weighted evenly, and grade from the start:
 * by-points weighting is a guess too, just an unlabeled one.  The guessed
 * weights are remembered so each card says "guess" until it is edited. */
function seedPolicy() {
  setYaml(state.api.seed_policy(state.csv, state.name, true));
  state.seedYaml = state.yaml;
  state.savedYaml = null;
  state.notice = null;
  const form = toJs(state.api.form_state(state.yaml));
  state.seedCat = {};
  for (const c of (form.ok ? form.cat_list : [])) {
    state.seedCat[c.name] = c.weight;
  }
}

/* a category still exactly as seedPolicy guessed it */
function isGuess(c) {
  return !!state.seedCat && Object.hasOwn(state.seedCat, c.name)
    && state.seedCat[c.name] === c.weight;
}

function useYaml(name, text) {
  // asked before anything is touched: a file that is not a policy must not
  // take the place of one that is
  const res = toJs(state.api.read_policy(text, name));
  if (!res.ok) return refuseFile(name, 'policy', res.error);

  // a policy with no gradebook beside it is a student's.  the file their
  // instructor posted is the whole of what they were given -- neither
  // gradescope nor canvas hands them an export worth reading -- so the
  // sheet to fill in is made from the policy itself
  if (!state.csv) return useStudentYaml(name, text);

  // in this order, so undo puts back the name the old policy was saved as
  setYaml(text);
  state.policyName = name;
  state.seedCat = null;
  // it came from a file, so that file is what unsaved is measured against
  state.savedYaml = text;
  state.notice = null;
  refresh();
  return true;
}

/* The student's way in: their policy, and a sheet of the term's work with
 * nothing entered against any of it. */
function useStudentYaml(name, text) {
  const res = toJs(state.api.student_sheet(text));
  if (!res.ok) return refuseFile(name, 'policy', res.error);

  $('pick-error').hidden = true;
  state.policyName = name;
  // the policy is in place before the sheet, because useCsv reads the policy
  // it finds to decide whether it is replacing one.  a new page for a new
  // reader, so nothing before it is anything to undo back to
  setYaml(text);
  clearHistory();
  state.savedYaml = text;
  state.seedYaml = null;
  state.seedCat = null;
  // no key while the blank sheet draws, or its first refresh would store
  // the empty sheet over what this browser kept
  state.studentKey = null;
  if (!useCsv(SHEET_NAME, res.csv, { sheet: true, nAss: res.n_ass })) {
    return false;
  }
  gsImportReset();
  resumeStudentWork(text);
  return true;
}

/* Every new policy document goes through here, so every one of them is a
 * step undo can take back.  An empty document is not a version anybody
 * would want to return to. */
function setYaml(text) {
  if (text === state.yaml) return;
  if (state.yaml) {
    state.undoList.push({ yaml: state.yaml, name: state.policyName });
    if (state.undoList.length > HIST_MAX) state.undoList.shift();
  }
  state.redoList = [];
  state.yaml = text;
}

function clearHistory() {
  state.undoList = [];
  state.redoList = [];
}

/* One step back or forward.  The current version goes onto the other list,
 * so undo and redo are each other's inverse however far either goes. */
function stepHistory(fromList, toList) {
  if (!state.csv || !fromList.length) return;
  toList.push({ yaml: state.yaml, name: state.policyName });
  const ver = fromList.pop();
  state.yaml = ver.yaml;
  state.policyName = ver.name;
  clearNotice();
  $('pick-error').hidden = true;
  refresh();
}

function undo() {
  stepHistory(state.undoList, state.redoList);
}

function redo() {
  stepHistory(state.redoList, state.undoList);
}

/* One place where a change becomes everything the page shows.  Widgets are
 * redrawn from the file, then the file is checked, then -- only if it is
 * usable -- grades and the charts follow. */
function refresh() {
  drawGsImport();
  if (state.solo && !state.yaml) return askForPolicy();

  const error = gradeSource();
  drawForm();
  if (check()) runGrades();
  else clearGrades();
  if (error) $('messages').innerHTML += msgList([error], 'error');
  drawFiles();
  drawExport();
  storeStudentWork();
  // the policy the preview was measured against has just changed
  if (!$('group-form').hidden) previewGroup();
}

/* the one student's graded row, when there is one */
function soloGraded() {
  if (!state.solo || !state.grades) return null;
  return (state.grades.student_list || [])
    .find((s) => s.email === state.solo) || null;
}

/* Half of what a student needs, and the page saying which half is missing.
 * Grading them by the default policy would produce a number, which is worse
 * than producing none: it would be wrong and look right. */
function askForPolicy() {
  clearGrades();
  state.form = null;
  $('stud-card').innerHTML = '';
  $('messages').innerHTML = msgList([NEED_POLICY], 'note');
  drawFiles();
  drawExport();
}

/* The csv the grades are computed from.  Rebuilt from the file as it arrived
 * every time, rather than edited in place, so that a supposition is undone by
 * deleting it and nothing accumulates. */
function gradeSource() {
  state.csvGraded = state.csv;
  if (!state.solo || !(Object.keys(state.whatIf).length
                       || Object.keys(state.whatIfDay).length)) return null;

  const res = toJs(state.api.what_if(state.csv, state.yaml,
                                     JSON.stringify(state.whatIf),
                                     JSON.stringify(state.whatIfDay)));
  if (res.ok) {
    state.csvGraded = res.csv;
    return null;
  }
  return res.error;
}

/* the csv to grade: the same string as the one loaded, unless a student has
 * supposed something */
function gradedCsv() {
  return state.csvGraded || state.csv;
}

function applyEdit(action, args) {
  const res = toJs(state.api.edit_policy(state.yaml, action,
                                         JSON.stringify(args || {})));
  // an edit that cannot apply leaves the document exactly as it was
  if (res.ok) {
    setYaml(res.yaml);
    // editing the kept policy is deciding to keep it, so the offer to
    // replace it has been answered and should stop taking up room -- as has
    // any file refused before the edit
    state.notice = null;
    $('pick-error').hidden = true;
  }
  refresh();
  // said after the redraw, which rewrites the messages: an edit refused in
  // silence reads as a control that does nothing
  if (!res.ok && res.error) {
    $('messages').innerHTML += msgList([res.error], 'error');
  }
}

/* ------------------------------------------------------------- the check */

function check() {
  const seq = ++state.seq;
  const rep = toJs(state.api.check_policy(gradedCsv(), state.yaml,
                                          state.name));
  if (seq !== state.seq) return rep.ok;

  state.report = rep;

  // whatever belongs to one assignment is shown on that assignment; what is
  // left is about the file, the roster or the letters, and has nowhere else
  // to go
  $('messages').innerHTML = noticeHtml() +
    msgList(rep.error_list, 'error') + msgList(rep.warn_list, 'warn') +
    makeupHtml(rep.makeup_list);
  return rep.ok;
}

/* An assignment only a few sat, counted on its own, scores everyone else a
 * zero.  Said where it cannot be missed, with the fix one click away when
 * check found the assignment it most likely stands in for. */
function makeupHtml(list) {
  if (state.solo) return '';
  return (list || []).map((m) =>
    `<div class="msg warn"><span class="what">warn</span>` +
    `${escapeHtml(m.text)}` + (m.partner
      ? ` <button type="button" class="small nag" data-makeup="${
        escapeHtml(m.name)}" data-makeup-to="${escapeHtml(m.partner)}"
        >take the best of ${escapeHtml(m.name)} and ${
        escapeHtml(m.partner)}</button>` : '') +
    '</div>').join('');
}

/* The check's messages are redrawn from the document on every edit.  This one
 * is not about the document -- it reports what the page did with a file, and
 * carries the only way back from it, so it outlives the redraw. */
function noticeHtml() {
  if (!state.notice) return '';
  return '<div class="msg note" id="notice"><span class="what">note</span>' +
    escapeHtml(state.notice) +
    '<button type="button" id="reseed" class="link">start a fresh policy' +
    '</button></div>';
}

function msgList(list, kind) {
  return (list || []).map((s) =>
    `<div class="msg ${kind}"><span class="what">${kind}</span>` +
    `${escapeHtml(s)}</div>`).join('');
}

/* ----------------------------------------------------- the policy widgets

 * The markup below is built as html strings.  Everything interpolated is
 * either a number computed here or passed through escapeHtml() -- assignment
 * and category names come from the user's csv and policy, so they are not
 * trusted markup. */

function drawForm() {
  const form = toJs(state.api.form_state(state.yaml));
  state.form = form;

  if (!form.ok) {
    $('cats').innerHTML =
      '<p class="empty">This policy file cannot be read as yaml, so the ' +
      'controls are paused.</p>';
      ['quick', 'waive-list', 'thresh-list', 'stud-card',
      'weight-table'].forEach((id) => ($(id).innerHTML = ''));
    return;
  }

  drawCategories(form);
  drawQuick(form);
  drawThresh(form);
  drawStudent(form);
  drawWaiveList(form);
  drawRosterFilter(form);

}

function catches(cat) {
  // exactly the substring rule python matches with
  return gradedNames().filter((n) => n.includes(cat));
}

/* The assignments as grading names them: a version group is one assignment,
 * its label, in place of its versions.  Which names a group combined is
 * python's answer (fnmatch, with its digit guard), so it is read off the last
 * grading rather than matched again here. */
function gradedNames() {
  const rowList = (state.grades || {}).row_list || [];
  const member = new Set(rowList.flatMap((r) => r.versions || []));
  const label = rowList.filter((r) => (r.versions || []).length)
    .map((r) => r.assignment);
  return [...state.assList.map((a) => a.name).filter((n) => !member.has(n)),
          ...label];
}

function drawCategories(form) {
  if (!form.cat_list.length) {
    // the one thing not visible from the controls: what happens with none
    $('cats').innerHTML = '<p class="empty">No categories yet — every ' +
      'assignment counts in proportion to its own points.</p>';
    return;
  }

  // guesses grade, so they say so until they are edited
  const nGuess = form.cat_list.filter(isGuess).length;
  const source = (state.catHintList || []).length
    ? 'your canvas groups and assignment names' : 'your assignment names';
  const guessNote = nGuess
    ? `<p class="guess-note">Guessed from ${source}, weighted evenly. ` +
      'Set the weights you mean and remove any category that is wrong.</p>'
    : '';

  state.catKey = gradedNames().join('\n');
  $('cats').innerHTML = guessNote + form.cat_list.map((c) => {
    const late = c.late || {};
    const on = !!c.late;
    const grace = late.grace_period_minutes;
    // one control for the two exclusive rules: which one, and how many
    const rule = ruleOf(c);
    const n = rule === 'keep' ? c.keep_high : c.drop_low;
    const nAss = catches(c.name).length;

    return `<div class="cat-card" data-cat="${escapeHtml(c.name)}">
      <div class="cat-head">
        <span class="cat-name">${escapeHtml(c.name)}</span>
        <label class="f">weight
          <input type="number" data-act="weight" min="0" step="1"
            value="${escapeHtml(c.weight)}"></label>
        <span class="cat-share">${c.weight_frac === null ? ''
          : (c.weight_frac * 100).toFixed(1) + '%'}</span>${isGuess(c)
          ? '<span class="tag guess" title="guessed when the gradebook '
            + 'loaded; edit the weight to make it yours">guess</span>'
          : ''}
        <span class="f"><select data-act="rule" aria-label="score rule">
          ${ruleOptions(rule)}</select>${rule ? `
          <select data-act="rule-n" aria-label="how many">
            ${countOptions(rule, n, nAss)}</select>` : ''}</span>
        <button type="button" class="x" data-act="remove"
          title="remove ${escapeHtml(c.name)}">&times;</button>
      </div>
      <div class="cat-late">
        <label class="f"><input type="checkbox" data-act="late-on"
          ${on ? 'checked' : ''}> late penalty</label>
        ${on ? `
        <label class="f"><input type="number" data-act="late-per" min="0"
          step="1" value="${pctOf(late.penalty_per_day)}">% per day</label>
        <label class="f"><input type="number" data-act="late-excuse" min="0"
          step="1" value="${late.excuse_day || 0}"> excused days</label>
        <label class="f"><input type="number" data-act="late-grace" min="0"
          step="15" value="${grace === undefined ? 60 : grace}"> min
          grace</label>` : ''}
      </div>
      ${catches(c.name).length ? ruleHint(c, catches(c.name).length) :
        '<div class="cat-hit"><span class="tag error">matches no ' +
        'assignment</span></div>'}
    </div>`;
  }).join('');
}

/* the two exclusive rules and the absence of either, so that every state
 * the file can be in is one the control can show */
function ruleOptions(rule) {
  return [['', 'no rule'], ['drop', 'drop lowest'],
          ['keep', 'keep highest']].map(
    ([v, label]) => `<option value="${v}"${v === rule ? ' selected' : ''}>`
      + `${label}</option>`).join('');
}

/* how many, as a list rather than a number box: 0 is the interesting value
 * and it does not read as one.  "all" and "none" say what it does, and the
 * choices stop at the assignments the category actually has.
 *
 * Whatever the file says is always among them, even out of range -- an
 * option list that omitted the current value would show the first one
 * instead, and the next click would write it. */
function countOptions(rule, n, nAss) {
  const max = rule === 'keep' ? nAss : Math.max(nAss - 1, 0);
  const valList = [0];
  for (let i = 1; i <= max; i++) valList.push(i);
  if (!valList.includes(n)) valList.push(n);

  return valList.map((v) => {
    const label = v === 0 ? (rule === 'keep' ? 'all' : 'none') : String(v);
    return `<option value="${escapeHtml(v)}"${v === n ? ' selected' : ''}>`
      + `${escapeHtml(label)}</option>`;
  }).join('');
}

/* which rule the file gives this category, or '' for neither.  a 0 is a
 * rule: the user picked it and has not said how many yet, and a control that
 * throws that away reads as a page which is not responding */
function ruleOf(c) {
  if (c.keep_high !== null && c.keep_high !== undefined) return 'keep';
  if (c.drop_low !== null && c.drop_low !== undefined) return 'drop';
  return '';
}

/* what the chosen rule does to this category, spelled out.  keep highest is
 * the one that needs saying: a student short of the number is averaged over
 * zeros, which is not what dropping the lowest few would have done */
function ruleHint(c, nAss) {
  const rule = ruleOf(c);
  if (rule && !(rule === 'keep' ? c.keep_high : c.drop_low)) {
    // legible, but still an entry that does nothing -- "no rule" removes it
    return `<div class="cat-rule">${rule === 'keep'
      ? 'every score counts, the same as no rule at all'
      : 'nothing is dropped, the same as no rule at all'}</div>`;
  }
  if (c.keep_high) {
    const short = c.keep_high > nAss
      ? `<span class="tag warn">only ${nAss} to count, so every one
         does</span>` : '';
    return `<div class="cat-rule">best ${c.keep_high} of ${nAss} count;
      anyone with fewer than ${c.keep_high} scores is averaged over zeros
      to make up the number ${short}</div>`;
  }
  if (c.drop_low) {
    return `<div class="cat-rule">the ${c.drop_low} lowest of ${nAss} are
      dropped, whatever they are for each student</div>`;
  }
  return '';
}

function pctOf(x) {
  return Math.round((Number(x) || 0) * 100);
}

function drawQuick(form) {
  const have = new Set(form.cat_list.map((c) => c.name));
  const guess = toJs(state.seed.guess_cat_list(
    state.assList.map((a) => a.name), state.catHintList))
    .filter((c) => !have.has(c));

  const label = state.catHintList.length
    ? 'add (from your canvas groups):' : 'add:';

  $('quick').innerHTML =
    (guess.length
      ? `<span class="quick-label">${label}</span>` + guess.map((c) =>
        `<button type="button" data-cat="${escapeHtml(c)}">${escapeHtml(c)}` +
        `</button>`).join('')
      : '') +
    `<button type="button" data-cat="" class="other">+ other…</button>`;
}

/* The weights table is also the assignments editor.  There is only one list
 * of assignments in a course, so there is one list of them on screen: what an
 * assignment is worth, what the class did on it, and what you have decided
 * about it, all on its own row.
 *
 * An assignment name opens a menu of what can be decided about it for the
 * whole class: leave it out, take the better of it and another, extra
 * credit.  Dragging one name onto another is a shortcut for the second; a
 * click never changes anything by itself, because a press that wobbles
 * under five pixels is still a click.  The last row adds work that has not
 * happened yet.
 */

const SORT_TUP = [
  { key: 'category', label: 'category', num: false },
  { key: 'assignment', label: 'assignment', num: false },
  { key: 'points', label: 'points', num: true },
  { key: 'extra', label: 'extra credit', num: true },
  { key: 'weight_in_cat', label: 'of category', num: true },
  { key: 'weight_total', label: 'of grade', num: true },
  { key: 'mean_nonzero', label: 'mean*', num: true },
  { key: 'complete_frac', label: 'submitted', num: true },
  { key: 'max', label: 'substitute', num: false },
];

/* Fixed, in the order SORT_TUP declares.  The substitute column grows a chip
 * the moment one assignment is dropped onto another, and a table sized by
 * its contents would re-lay every other column out from under the cursor. */
const COL_WIDTH_TUP = ['8%', '17%', '6%', '12%', '11%', '9%', '8%', '9%',
                       '20%'];

function sortRows(rowList) {
  const sort = state.sort;
  if (!sort) return rowList;

  const col = SORT_TUP.find((c) => c.key === sort.key);
  const dir = sort.dir === 'down' ? -1 : 1;

  return [...rowList].sort((a, b) => {
    const x = sortValue(a, sort.key);
    const y = sortValue(b, sort.key);
    // an assignment with no value sorts last whichever way the column goes
    if (x === null) return 1;
    if (y === null) return -1;
    if (col && col.num) return (x - y) * dir;
    return String(x).localeCompare(String(y)) * dir;
  });
}

function sortValue(row, key) {
  if (key === 'complete_frac') {
    return row.n_student ? row.n_complete / row.n_student : null;
  }
  if (key === 'max') {
    const ver = row.versions || [];
    if (ver.length) return `best of ${ver.join(', ')}`;
    return (maxOf(row.assignment) || []).join(', ') || null;
  }
  if (key === 'extra') return isExtra(row.assignment) ? 1 : 0;
  const v = row[key];
  return v === undefined ? null : v;
}

/* The policy's version group whose label is ass, as the file writes it:
 * {label, pattern_list}, or null. */
function groupOf(ass) {
  return ((state.form || {}).version_list || [])
    .find((g) => normName(g.label) === ass) || null;
}

/* a name the way python's assign_list.normalize writes it */
function normName(s) {
  return String(s).replace(/\s+/g, '').toLowerCase();
}

function maxOf(ass) {
  const hit = ((state.form || {}).sub_list || [])
    .find((s) => s.target === ass);
  return hit ? hit.ass_list : null;
}

/* Names in the policy are matched the way python matches them: as fragments,
 * so `extra_credit: [bonus]` catches every bonus without naming each. */
function isExtra(ass) {
  return ((state.form || {}).extra_list || []).some((e) => ass.includes(e));
}

function drawWeightTable() {
  const res = state.grades;
  if (!res) return ($('weight-table').innerHTML = '');

  const problem = ((state.report || {}).ass_problem_dict) || {};
  const excluded = ((state.report || {}).excluded_list || []);
  const exclSet = new Set(excluded.map((a) => a.name));

  // every assignment in one list, graded or not: a table that omits the
  // excluded ones agrees they never existed, and they are the ones you are
  // most likely to want back
  closeAssMenu();

  const rowList = sortRows([
    ...res.row_list,
    ...excluded.map((a) => ({
      category: null, assignment: a.name, points: a.points,
      weight_in_cat: null, weight_total: null, mean_nonzero: null,
      n_complete: a.n_complete, n_student: a.n_student,
      excluded_by: a.excluded_by,
    })),
  ]);

  // grouping only reads as grouping while the rows are in category order
  const grouped = !state.sort;
  let last = null;

  if (grouped) stableOrder(rowList);

  const row = rowList.map((r) => {
    const shown = r.category
      || ((state.form || {}).cat_list || [])
        .map((c) => c.name).find((c) => r.assignment.includes(c))
      || '—';
    const cat = !grouped ? shown : (shown === last ? '' : shown);
    if (grouped) last = shown;

    const note = (problem[r.assignment] || []).map((s) =>
      `<div class="row-warn">${escapeHtml(s)}</div>`).join('');

    const off = exclSet.has(r.assignment);
    const cls = [grouped && cat ? 'grp' : '', note ? 'flag-none' : '',
                 off ? 'dropped' : ''].filter(Boolean);

    return `<tr${cls.length ? ` class="${cls.join(' ')}"` : ''}>
      <td class="cat">${escapeHtml(cat)}</td>
      <td class="name">${assChip(r, off)}${note}${whyNote(r)}</td>
      <td class="num">${r.points === null ? '–' : fmtNum(r.points)}</td>
      <td class="num">${extraCell(r)}</td>
      <td class="num">${frac(r.weight_in_cat)}</td>
      <td class="num strong">${frac(r.weight_total)}</td>
      <td class="num">${pct(r.mean_nonzero)}</td>
      <td class="num">${r.n_complete === null ? '–'
        : `${r.n_complete}/${r.n_student}`}</td>
      <td>${maxCell(r)}</td>
    </tr>`;
  }).join('');

  $('weight-table').innerHTML = `<table class="weights">
    <colgroup>${COL_WIDTH_TUP.map((w) => `<col style="width:${w}">`)
    .join('')}</colgroup>
    <thead><tr>${SORT_TUP.map(headCell).join('')}</tr></thead>
    <tbody>${row}${addRow()}</tbody></table>
    <p class="hint">* mean among non-zero scores</p>`;
}

/* Leaving an assignment out must not move it.  Excluded assignments arrive
 * from a different list than graded ones, so appending them sends a row to
 * the bottom the moment it is switched off -- and the row you just clicked
 * is the one you are still looking at.  Position comes from the assignment,
 * never from what has been decided about it. */
function stableOrder(rowList) {
  const order = ((state.form || {}).cat_list || []).map((c) => c.name);

  const key = (r) => {
    const cat = r.category
      || order.find((c) => r.assignment.includes(c));
    const idx = cat === undefined || cat === null ? order.length
      : order.indexOf(cat);
    return [idx < 0 ? order.length : idx, r.assignment];
  };

  rowList.sort((a, b) => {
    const x = key(a);
    const y = key(b);
    return x[0] - y[0] || String(x[1]).localeCompare(String(y[1]));
  });
}

function headCell(col) {
  const on = state.sort && state.sort.key === col.key;
  const arrow = on ? (state.sort.dir === 'down' ? ' ▼' : ' ▲') : '';
  return `<th class="${col.num ? 'num ' : ''}sortable" data-sort="${col.key}"
    title="sort by ${escapeHtml(col.label)}">${escapeHtml(col.label)}${
    arrow}</th>`;
}

function assChip(r, off) {
  const ver = r.versions || [];
  const why = (ver.length ? `the best of ${ver.join(', ')}. ` : '')
    + (off ? 'left out for everyone — click for options'
      : 'click for options, or drag onto another assignment to take the '
        + 'better of both');

  return `<span class="chip ass ${off ? 'is-off' : ''}" data-ass="${
    escapeHtml(r.assignment)}" role="button" tabindex="0"
    aria-haspopup="menu" aria-expanded="false"
    title="${escapeHtml(why)}"><span class="chip-k">${
    escapeHtml(r.assignment)}</span>${ver.length
      ? `<span class="chip-v chip-ver">${ver.length} ${
        plural(ver.length, 'version')}</span>` : ''}${r.planned
      ? '<span class="chip-v">(planned)</span>' : ''}<span class="caret"
    aria-hidden="true">▾</span></span>`
    + (r.planned ? `<button type="button" class="x" data-unplan="${
      escapeHtml(r.assignment)}" title="remove this assignment"
      >&times;</button>` : '');
}

/* Extra credit counts towards what a student earned and not towards what
 * was available, so it can only raise a grade -- and skipping it costs
 * nothing, which is the difference between extra credit and an assignment. */
function extraCell(r) {
  const on = isExtra(r.assignment);
  return `<input type="checkbox" data-extra="${escapeHtml(r.assignment)}"${
    on ? ' checked' : ''} title="${on
    ? 'extra credit: its points are not part of the grade it is a share of'
    : 'make this extra credit: it can raise a grade but never lower one'}">`;
}

function whyNote(r) {
  if (!r.excluded_by) return '';
  // left out because another assignment takes its score: say where it went
  const into = ((state.form || {}).sub_list || [])
    .filter((s) => s.ass_list.includes(r.assignment)).map((s) => s.target);
  const why = into.length
    ? `${r.excluded_by}, counted through ${into.join(', ')}` : r.excluded_by;
  return `<div class="row-warn">${escapeHtml(why)}</div>`;
}

function maxCell(r) {
  return versionCell(r) + subCell(r);
}

/* A version group takes each student's best version, which is a substitute
 * the policy writes as a pattern: said in the same column, undone the same
 * way.  A planned label none of whose versions are uploaded says what it is
 * waiting for. */
function versionCell(r) {
  const group = groupOf(r.assignment);
  const ver = r.versions || [];
  if (!group && !ver.length) return '';
  const what = ver.length ? ver.join(', ')
    : `${(group ? group.pattern_list : []).join(', ')} (none uploaded yet)`;
  const label = group ? group.label : r.assignment;
  return `<span class="chip is-max">
      <span class="chip-v">best of ${escapeHtml(what)}</span>
      <button type="button" data-unversion="${escapeHtml(label)}"
        title="count its versions separately"
        aria-label="count the versions of ${escapeHtml(label)} separately"
        >&times;</button>
    </span>`;
}

function subCell(r) {
  const from = maxOf(r.assignment);
  if (!from) return '';

  // the alternates count twice unless they are excluded as well, which is
  // the mistake this invites, so the offer to fix it sits on the row
  const open = from.filter((a) => !((state.form || {}).exclude_list || [])
    .some((e) => a.includes(e)));

  return `<span class="chip is-max">
      <span class="chip-v">${escapeHtml(r.assignment)} = max(${
    escapeHtml([r.assignment, ...from].join(', '))})</span>
      <button type="button" data-unsub="${escapeHtml(r.assignment)}"
        title="${escapeHtml(`undo: count ${from.join(', ')} on its own again`)
        }" aria-label="undo this merge">&times;</button>
    </span>` + (open.length
    ? `<button type="button" class="small nag" data-excl-add="${
      escapeHtml(open.join(','))}">also leave out ${
      escapeHtml(open.join(', '))}</button>` : '');
}

function addRow() {
  return `<tr class="add-row">
    <td><button type="button" id="plan-go" class="plus"
      title="add an assignment">+</button></td>
    <td><input type="text" id="plan-name" placeholder="assignment"></td>
    <td class="num"><input type="number" id="plan-points" min="1" step="1"
      placeholder="pts" class="pct"></td>
    <td colspan="6"></td>
  </tr>`;
}

function frac(x) {
  return x === null || x === undefined ? '–' : `${(x * 100).toFixed(1)}%`;
}

/* ------------------------------------------------------------ assignments */

/* ---------------------------------------------------------- letter grades */

function drawThresh(form) {
  const list = form.thresh_list;
  $('letters-sub').textContent = (list.length && list[0].is_default)
    ? 'the defaults' : `${list.length} letters`;

  $('thresh-list').innerHTML = '<table class="thresh"><tbody>' +
    list.map((t, i) => `<tr>
      <td><input type="number" data-thresh="${i}" data-k="perc" min="0"
        max="100" step="${CUT_STEP * 100}" class="pct" value="${
        Math.round(t.perc * 1000) / 10}"></td>
      <td class="unit">% and up earns</td>
      <td><input type="text" data-thresh="${i}" data-k="letter" class="ltr"
        value="${escapeHtml(t.letter)}"></td>
      <td class="thresh-n" data-letter-n="${i}"></td>
      <td><button type="button" class="x" data-thresh-drop="${i}"
        title="remove">&times;</button></td>
    </tr>`).join('') + '</tbody></table>';
}

/* How many students each letter holds, beside its cutoff: the number a
 * cutoff is moved to change.  Filled in after grading, which runs after the
 * form is drawn, and left blank while grading fails. */
function drawLetterCount() {
  const count = {};
  for (const t of (state.grades || {}).letter_list || []) {
    count[t.letter] = t.n;
  }
  document.querySelectorAll('#thresh-list [data-letter-n]').forEach((td) => {
    const row = td.closest('tr');
    const n = count[row.querySelector('[data-k="letter"]').value.trim()];
    td.textContent = n ? `${n} student${n === 1 ? '' : 's'}` : '';
  });
}

function threshFromForm() {
  return [...document.querySelectorAll('#thresh-list tr')].map((tr) => ({
    perc: Number(tr.querySelector('[data-k="perc"]').value) / 100,
    letter: tr.querySelector('[data-k="letter"]').value.trim(),
  })).filter((t) => t.letter);
}

/* ---------------------------------------------------------------- students */

function drawRoster() {
  $('roster').innerHTML = state.studentList.map((s) => {
    const name = [s.first, s.last].filter(Boolean).join(' ');
    return `<option value="${escapeHtml(s.email)}">${escapeHtml(name)}` +
      `</option>`;
  }).join('');
}

function pickedStudent() {
  // a page about one student is always about that student: there is nobody
  // to pick, and no picker to pick them with
  const email = state.solo || $('stud').value.trim();
  return state.studentList.find((s) => s.email === email) || null;
}

function waiveOf(form, kind) {
  return kind === 'waive_late' ? form.waive_late_list : form.waive_list;
}

function drawStudent(form) {
  if (!form || !form.ok) return;
  const stud = pickedStudent();
  $('stud-clear').hidden = !$('stud').value.trim();

  if (!stud) {
    $('stud-card').innerHTML = $('stud').value.trim()
      ? '<p class="empty">No student with that email. Pick one from the ' +
        'list — the roster comes from your csv, so a student chosen here ' +
        'can never be a typo.</p>'
      : '<p class="empty">Pick a student to see their grade, waive an ' +
        'assignment, or give them extra late days.</p>';
    return;
  }

  const graded = ((state.grades || {}).student_list || [])
    .find((s) => s.email === stud.email);

  if (state.solo) return drawSoloCard(form, stud, graded);

  $('stud-card').innerHTML = `
    <div class="stud-card">
      <div class="stud-head">
        ${studHeadName(stud)}
        ${graded && !state.solo ? `<button type="button" class="link
          stud-file" id="stud-csv">${escapeHtml(studentFile(stud))}</button>`
          : ''}
        ${graded
          ? `<span class="stud-grade">${delta(stud, graded)}${pct(graded.mean)}
              <span class="stud-letter">${escapeHtml(graded.letter)}</span>
             </span>`
          : '<span class="empty">no grade yet</span>'}
      </div>
      ${graded ? catRow(graded) : ''}
      ${graded ? scoreGrid(graded, stud) : ''}
      ${graded ? lateGrid(graded) : ''}
      ${excuseRow(form, stud)}
      ${noteBox(form, stud)}
      ${graded ? auditLog(graded) : ''}
    </div>`;
}

/* Why this student's grade was adjusted, in the instructor's own words.  It
 * is kept in the policy next to the adjustment it explains, so that the
 * reason outlives the email thread that produced it -- and so that the
 * person asking in May is answered by the file rather than by memory. */
function noteBox(form, stud) {
  const note = (form.note_dict || {})[stud.email] || '';
  const hint = 'note to self — why this grade was adjusted? '
    + 'store a note in the YAML for future reference';

  return `<div class="stud-note"><textarea id="stud-note" rows="3"
    placeholder="${escapeHtml(hint)}">${
  escapeHtml(note)}</textarea></div>`;
}

function catRow(graded) {
  const cell = ([k, v]) =>
    `<span class="mini"><span class="mini-k">${escapeHtml(k)}</span>` +
    `<span class="mini-v">${pct(v)}</span></span>`;

  const cat = Object.entries(graded.cat_dict).map(cell).join('');
  return cat ? `<div class="mini-row cat-means">${cat}</div>` : '';
}

/* Scores grouped by the categories the policy already defines, because
 * fifteen chips in one row is a list and four rows of four is a gradebook. */
function scoreRows(graded, chipOf) {
  const group = new Map();
  for (const a of graded.ass_list) {
    const key = a.category || 'other';
    if (!group.has(key)) group.set(key, []);
    group.get(key).push(a);
  }

  return [...group.entries()].map(([cat, list]) => `
    <div class="grid-group">
      <span class="grid-k">${escapeHtml(cat)}</span>
      <div class="chips">${list.map(chipOf).join('')}</div>
    </div>`).join('');
}

/* Clicking one waives it: the thing an instructor came here to do. */
function scoreGrid(graded, stud) {
  const block = scoreRows(graded, scoreChip);

  return `<div class="waive-row block">
    <span class="field-k">scores <span class="sub">click to waive, drag
      one onto another to take the best of both</span></span>
    <div class="grid">${block}${maxGroup(stud)}</div>
  </div>`;
}

/* ------------------------------------------------- a student's own card

   One card for the reader whose grade it is: the grade (once there is
   one), then a fold per category that lists its assignments, a score box
   each, and what became of each score, then the arithmetic that turns
   them into the category mean and its share of the grade.  The instructor's
   card (above) is drawn separately. */

/* whether a sheet has any score in it yet: until it has, a grade would be
 * the overrides alone (a survey everyone gets), which is no estimate */
function hasEntered() {
  return !state.sheet || Object.keys(state.whatIf).length > 0;
}

function drawSoloCard(form, stud, graded) {
  if (state.sheet && state.step === 'input') {
    $('stud-card').innerHTML = '';
    return;
  }
  const catList = form.cat_list || [];
  const assList = (graded && graded.ass_list) || [];

  // categories in policy order, then anything no category catches
  const byCat = new Map(catList.map((c) => [c.name, []]));
  const loose = [];
  for (const a of assList) {
    if (a.category && byCat.has(a.category)) byCat.get(a.category).push(a);
    else loose.push(a);
  }

  // numeric order, so quiz2 sits before quiz10
  const byName = (a, b) => a.name.localeCompare(b.name, undefined,
    { numeric: true });
  for (const list of byCat.values()) list.sort(byName);
  loose.sort(byName);

  const fold = catList.map((c) => catFold(c, byCat.get(c.name), graded))
    .join('') + (loose.length ? looseFold(loose) : '');

  $('stud-card').innerHTML = `
    <div class="stud-card solo-card">
      ${soloHead(stud, graded, catList)}
      ${graded ? legendHtml() : ''}
      <div class="cat-folds">${fold}</div>
      ${graded && hasEntered() ? gradeSum(graded, catList) : ''}
      ${adjustBlock(form, stud)}
      ${graded ? adjustForm(form, stud, graded) : ''}
      ${graded && hasEntered() ? threshRow(graded) : ''}
      ${graded ? auditLog(graded) : ''}
    </div>`;
}

/* The grade, or the prompt for one; and which categories it leaves out,
 * since a category with nothing in it weighs on nothing yet. */
function soloHead(stud, graded, catList) {
  if (!graded) {
    return `<div class="stud-head">${studHeadName(stud)}
      <span class="empty">no grade yet</span></div>`;
  }
  if (!hasEntered()) {
    // the first estimate is not a move from the overrides-only number
    delete state.meanSeen[stud.email];
    return `<div class="stud-head solo-head">
      <p class="solo-prompt">Enter a score below to see your
        grade.</p></div>`;
  }

  const empty = catList.filter((c) => graded.cat_dict[c.name] == null)
    .map((c) => c.name);
  const note = empty.length
    ? `<p class="hint solo-so-far">So far: nothing entered for ${
      escapeHtml(empty.join(', '))}, so the grade is over the rest.</p>`
    : '';

  // drawForm draws the card once more before grading catches up with the
  // last keystroke; a move measured from that is not one
  const fresh = state.gradesCsv === gradedCsv();
  return `<div class="stud-head solo-head">
      ${studHeadName(stud)}
      <span class="stud-grade">${fresh ? delta(stud, graded) : ''}${
  pct(graded.mean)}
        <span class="stud-letter">${escapeHtml(graded.letter)}</span>
      </span>
    </div>${note}`;
}

/* the one key to the marks used in the folds below */
function legendHtml() {
  return `<p class="legend" aria-hidden="true">
    <span class="lg lg-in">counted</span>
    <span class="lg lg-out">not counted</span>
    <span class="lg lg-late">late</span>
    <span class="lg-how">open a category to see how each score counts</span>
  </p>`;
}

/* The category's rule in a phrase, as a student needs it to read the fold:
 * what is dropped or kept, and what lateness costs. */
function ruleText(c) {
  const part = [];
  if (c.drop_low) part.push(`lowest ${c.drop_low} dropped`);
  if (c.keep_high) {
    part.push(state.sheet ? `best ${c.keep_high} of what you enter count`
      : `best ${c.keep_high} count`);
  }
  if (c.late) {
    let text = `late: −${pctOf(c.late.penalty_per_day)}% a day`;
    if (c.late.excuse_day) {
      text += ` after ${c.late.excuse_day} free ${
        plural(c.late.excuse_day, 'day')}`;
    }
    part.push(text);
  }
  return part.join(' · ');
}

function share(frac) {
  return frac == null ? '' : `${Math.round(frac * 1000) / 10}%`;
}

/* One category: a summary line (its mean, its weight, how many scores
 * count), opening onto its assignments and the arithmetic. */
function catFold(c, list, graded) {
  const mean = graded ? graded.cat_dict[c.name] : null;
  const nIn = list.filter((a) => a.counted && !a.waived).length;
  const nEntered = list.filter((a) => a.perc != null && !a.waived).length;
  const rule = ruleText(c);
  const bar = mean == null ? 0 : Math.max(0, Math.min(1, mean));

  const count = !nEntered ? 'nothing entered'
    : `${nIn} of ${list.length} counted`;

  return `<details class="cat-fold" data-fold="cat:${escapeHtml(c.name)}"${
    foldOpen(`cat:${c.name}`)}>
    <summary>
      <span class="cf-name">${escapeHtml(c.name)}</span>
      <span class="cf-bar" aria-hidden="true"><span style="width:${
        (bar * 100).toFixed(1)}%"></span></span>
      <span class="cf-mean">${mean == null ? '–' : pct(mean)}</span>
      <span class="cf-w">${share(c.weight_frac)} of grade</span>
      <span class="cf-n">${count}</span>
      ${rule ? `<span class="cf-rule">${escapeHtml(rule)}</span>` : ''}
    </summary>
    <ol class="ass-rows">${list.map((a, i) => assRow(a, c, i)).join('')}</ol>
    ${graded ? catFoot(c, list, graded) : ''}
  </details>`;
}

/* work no category catches: listed so it can be found, weighing nothing */
function looseFold(list) {
  return `<details class="cat-fold" data-fold="cat:"${foldOpen('cat:')}>
    <summary><span class="cf-name">other</span>
      <span class="cf-n">in no category, so not counted</span></summary>
    <ol class="ass-rows">${list.map((a, i) => assRow(a, null, i)).join('')}
    </ol>
  </details>`;
}

/* What became of one score, and whether it is in the mean.
 *
 * Returns:
 *   fate (object): {text, counted, late}; late is the days late charged,
 *     0 when none */
function fateOf(a, c) {
  const zeroed = ((state.gsLast || {}).zeroed || []).includes(a.name)
    && state.whatIf[a.name] === 0;

  if (a.waived) return { text: 'waived', counted: false, late: 0 };
  if (a.perc == null) {
    return a.counted
      ? { text: 'blank, counted as 0', counted: true, late: 0 }
      : { text: 'blank, not counted', counted: false, late: 0 };
  }
  if (!c) return { text: 'in no category, not counted', counted: false };
  if (!a.counted) {
    const text = c.drop_low ? 'dropped: lowest'
      : c.keep_high ? (state.sheet
        ? `best ${c.keep_high} of what you entered: not counted`
        : `not in the best ${c.keep_high}`)
        : 'not counted';
    return { text, counted: false, late: 0 };
  }

  const part = [zeroed ? 'counted as 0: no submission, past due'
    : !state.sheet && !a.submitted ? 'counted: no submission, so 0'
      : a.override ? `counted: set to ${pct(a.perc)} for everyone`
        : a.extra ? 'counted: extra credit' : 'counted'];
  const late = a.late_cat && a.late_days && !a.late_waived ? a.late_days : 0;
  if (late) part.push(`${late} ${plural(late, 'day')} late`);
  if (a.late_cat && a.late_days && a.late_waived) {
    part.push('late penalty forgiven');
  }
  return { text: part.join(', '), counted: true, late };
}

/* One assignment: its name, a box for its score (and its days late, where
 * lateness costs), and what became of it.  --i staggers the reveal when a
 * fold is opened. */
function assRow(a, c, i) {
  const fate = fateOf(a, c);
  const points = a.points == null ? '' : a.points;

  let box;
  if (a.waived) {
    box = '<span class="ar-box ar-none">—</span>';
  } else {
    const supposed = Object.hasOwn(state.whatIf, a.name);
    const given = a.perc == null || (!state.sheet && !a.submitted) ? ''
      : Math.round(a.perc * points * 100) / 100;
    const value = supposed ? state.whatIf[a.name]
      : state.sheet && !a.override ? '' : given;
    box = `<span class="ar-box"><input type="number" step="any" min="0"
      data-whatif="${escapeHtml(a.name)}" value="${value}" placeholder="—"
      aria-label="${escapeHtml(a.name)} score"${
      a.override && !supposed ? ' disabled' : ''}><span class="of">/ ${
      escapeHtml(String(points))}</span></span>`;
  }

  // days late, where a penalty could act on it and there is a score
  let late = '';
  if (a.late_cat && !a.waived && a.perc != null) {
    const entered = Object.hasOwn(state.whatIfDay, a.name);
    const value = entered ? state.whatIfDay[a.name] : (a.late_days || '');
    late = `<label class="ar-late">late <input type="number" step="1"
      min="0" data-whatif-day="${escapeHtml(a.name)}" value="${value}"
      placeholder="0" aria-label="${escapeHtml(a.name)} days late"> d</label>`;
  }

  const also = (a.also || []).length
    ? ` <span class="chip-also" title="${escapeHtml(
      `one box for every version (${a.also.join(', ')}): type the score of `
      + 'the version you sat')}">any version</span>` : '';

  return `<li class="ass-row ${fate.counted ? 'is-in' : 'is-out'}${
    fate.late ? ' is-late' : ''}" style="--i:${i}">
    <span class="ar-name">${escapeHtml(a.name)}${also}</span>
    ${box}${late}
    <span class="ar-fate">${escapeHtml(fate.text)}</span>
  </li>`;
}

/* How the category's mean came out: points over the counted scores, the
 * late penalty on top, and the share of the grade it carries.  Each line
 * is shown only where it reproduces the mean python computed, so the page
 * never prints arithmetic that disagrees with the grade. */
function catFoot(c, list, graded) {
  const mean = graded.cat_dict[c.name];
  if (mean == null) {
    return '<p class="cf-foot">Nothing counted yet, so this category is '
      + 'left out of the grade.</p>';
  }

  const inList = list.filter((a) => a.counted && !a.waived);
  let earned = 0;
  let avail = 0;
  for (const a of inList) {
    earned += (a.perc || 0) * a.points;
    if (!a.extra) avail += a.points;
  }

  const late = (graded.late_dict || {})[c.name];
  const penalty = (late && late.penalty) || 0;
  const line = [];
  if (avail && Math.abs(earned / avail + penalty - Math.max(mean, 0)) < 5e-4
      || avail && penalty && Math.abs(earned / avail + penalty) < 5e-4) {
    line.push(`${fmtNum(earned)} of ${fmtNum(avail)} points counted = ${
      pct(earned / avail)}`);
  }
  if (penalty) {
    line.push(`late: ${late.days_used} ${plural(late.days_used, 'day')}, ${
      late.days_excused} free, ${late.days_unexcused} charged = ${
      pct(penalty)}`);
  }
  line.push(`<b>${escapeHtml(c.name)} = ${pct(mean)}</b>, worth ${
    share(c.weight_frac)} of the grade`);

  return `<p class="cf-foot">${line.join('<br>')}</p>`;
}

/* The categories into the grade, as one sum.  A category with nothing in
 * it is left out and the rest scaled up to fill its share, which is what
 * average() does; the line says so when it happens. */
function gradeSum(graded, catList) {
  const used = catList.filter((c) => graded.cat_dict[c.name] != null
    && c.weight_frac != null);
  if (!used.length || graded.mean == null) return '';

  const wSum = used.reduce((t, c) => t + c.weight_frac, 0);
  const total = used.reduce(
    (t, c) => t + c.weight_frac * graded.cat_dict[c.name], 0);
  if (Math.abs(total / wSum - graded.mean) > 5e-4) return '';

  const term = used.map((c) => `${share(c.weight_frac)} × ${
    pct(graded.cat_dict[c.name])}`).join(' + ');
  const scale = wSum < 1 - 1e-9
    ? ` = ${pct(total)} of the ${share(wSum)} entered, scaled to ${
      pct(graded.mean)}`
    : ` = ${pct(graded.mean)}`;

  return `<p class="grade-sum"><span class="field-k">your grade</span>
    ${escapeHtml(term + scale)}</p>`;
}

/* Where a student says what they were told about themselves: a waiver, a
 * forgiven late penalty, a makeup that counts as the better of two, extra
 * late days.  Each writes the section an instructor's copy would. */
function adjustForm(form, stud, graded) {
  const list = graded.ass_list || [];
  const opt = (filter) => list.filter(filter).map((a) =>
    `<option value="${escapeHtml(a.name)}">${escapeHtml(a.name)}</option>`)
    .join('');
  const pick = (attr, filter, label) => `<select ${attr}
    aria-label="${escapeHtml(label)}"><option value="">${
    escapeHtml(label)}…</option>${opt(filter)}</select>`;

  const lateCat = form.cat_list.filter((c) => c.late);
  const extraDays = lateCat.map((c) => {
    const off = ((c.late || {}).excuse_day_offset || {})[stud.email] || 0;
    return `<label class="f">extra late days, ${escapeHtml(c.name)}
      <input type="number" data-excuse="${escapeHtml(c.name)}" step="1"
        value="${off}"></label>`;
  }).join('');

  return `<details class="adjust-add" data-fold="adjust-add"${
    foldOpen('adjust-add')}>
    <summary>I was given an adjustment…</summary>
    <p class="hint">Only what your instructor told you. It changes this
      page, nothing else.</p>
    <div class="adjust-form">
      <label class="f">waive (not counted)
        ${pick('data-adjust="waive"', (a) => !a.waived, 'assignment')}</label>
      ${lateCat.length ? `<label class="f">forgive late penalty
        ${pick('data-adjust="waive_late"',
    (a) => a.late_cat && !a.late_waived, 'assignment')}</label>` : ''}
      <span class="f adjust-max">counts as the better of
        ${pick('id="max-to"', (a) => !a.waived, 'this')} and
        ${pick('id="max-from"', (a) => !a.waived, 'that')}
        <button type="button" class="small secondary"
          id="max-add">add</button></span>
      ${extraDays}
    </div>
  </details>`;
}

/* Everything this estimate is assuming about the reader in particular.
 *
 * The policy they were given is the class's, so it holds none of it -- and a
 * student who was emailed about a waiver has to say so (adjustForm) or read a
 * number that is not theirs.  Shown only when there is one: the add control
 * stays below it either way.
 *
 * Everything here writes the same yaml sections an instructor's copy would,
 * so a policy annotated this way is one the command line reads too. */
function adjustBlock(form, stud) {
  const waived = waiveList(form, 'waive');
  const forgiven = waiveList(form, 'waive_late');
  const offList = excuseOffsets(form, stud);

  const row = [
    ...waived.map((ass) => adjustChip('waive', ass, 'waived')),
    ...forgiven.map((ass) =>
      adjustChip('waive_late', ass, 'late penalty forgiven')),
    // a best-of-both is an assumption like any other, and this list saying
    // "nothing" while one was in force would be the list being wrong
    ...maxTargets(stud).map(([target, fromList]) => adjustChip(
      'max', target, `best of ${[target, ...fromList].join(', ')}`)),
    ...offList.map((c) => adjustChip(
      'excuse', c.name, `${c.days > 0 ? '+' : ''}${c.days} late `
      + `${plural(Math.abs(c.days), 'day')}`)),
  ].join('');

  if (!row) return '';
  return `<div class="waive-row block adjust">
    <span class="field-k">your adjustments</span>
    <div class="grid"><div class="chips">${row}</div></div>
  </div>`;
}

/* every assignment named in one of the two waive sections, for this reader */
function waiveList(form, kind) {
  const cur = (waiveOf(form, kind) || [])
    .find((w) => w.email === (state.solo || ''))
    || (waiveOf(form, kind) || [])[0];
  return (cur || {}).ass_list || [];
}

function maxTargets(stud) {
  const cur = ((state.form || {}).max_list || [])
    .find((s) => s.email === stud.email);
  return Object.entries((cur || {}).target_dict || {});
}


function excuseOffsets(form, stud) {
  return (form.cat_list || []).filter((c) => c.late).map((c) => ({
    name: c.name,
    days: ((c.late || {}).excuse_day_offset || {})[stud.email] || 0,
  })).filter((c) => c.days);
}

function adjustChip(kind, ass, said) {
  return `<span class="chip is-adjust">
    <span class="chip-k">${escapeHtml(ass)}</span>
    <span class="chip-v">${escapeHtml(said)}</span>
    <button type="button" data-unadjust="${escapeHtml(kind)}"
      data-ass="${escapeHtml(ass)}" title="take this back out">&times;</button>
  </span>`;
}

/* Where the letters fall, because the question a grade provokes is how far
 * away the next one is.  Read from the policy that produced the letter, so
 * the answer cannot be a different set of cutoffs than the one applied. */
function threshRow(graded) {
  const list = (state.grades || {}).thresh_list || [];
  if (!list.length) return '';

  const cell = (item) => `<span class="mini${
    item.letter === graded.letter ? ' is-mine' : ''}">
    <span class="mini-k">${escapeHtml(item.letter)}</span>
    <span class="mini-v">${pct(item.perc)}${
  item.letter === graded.letter ? ' · yours' : ''}</span></span>`;

  return `<details class="audit" data-fold="thresh"${foldOpen('thresh')}>
    <summary>letter grades <span class="sub">what each one takes</span>
    </summary>
    <div class="mini-row">${list.map(cell).join('')}</div>
  </details>`;
}

/* The maxes standing for this student, as one more row of the same grid --
 * they are a kind of score, arrived at differently.  Each says its whole
 * arithmetic, because a drag is easy to make by accident and otherwise
 * leaves no mark on the score it changed. */
function maxGroup(stud) {
  const cur = ((state.form || {}).max_list || [])
    .find((s) => s.email === stud.email);
  const entries = Object.entries((cur || {}).target_dict || {});
  if (!entries.length) return '';

  const chip = entries.map(([target, fromList]) =>
    `<span class="chip is-max">
      <span class="chip-v">${escapeHtml(target)} = max(${
        escapeHtml([target, ...fromList].join(', '))})</span>
      <button type="button" data-unmax="${escapeHtml(target)}"
        title="undo this">&times;</button>
    </span>`).join('');

  return `<div class="grid-group">
    <span class="grid-k">max</span>
    <div class="chips">${chip}</div>
  </div>`;
}

function scoreChip(a) {
  let cls = 'score';
  let text;

  if (a.waived) {
    cls += ' is-waived';
    text = 'waived';
  } else if (a.planned) {
    cls += ' is-planned';
    text = '(planned)';
  } else if (!a.submitted) {
    // a blank and a zero are both 0 points and mean different things
    cls += ' is-missing';
    text = 'none';
  } else if (a.perc === null) {
    cls += ' is-waived';
    text = '—';
  } else {
    if (a.perc === 0) cls += ' is-zero';
    text = `${Math.round(a.perc * 100)}%`;
  }

  const why = a.waived ? 'waived — click to count it again'
    : a.planned ? 'not assigned yet'
      : !a.submitted
        ? 'nothing submitted, counts as zero — click to waive, '
          + 'drag to another assignment to copy'
        : 'click to waive, drag to another assignment to copy';

  // a span rather than a button, dragged by pointer events rather than the
  // draggable attribute: see the pointerdown handler for why
  return `<span class="chip ${cls}" data-score="${escapeHtml(a.name)}"
    role="button" tabindex="0"
    title="${escapeHtml(why)}">` +
    `<span class="chip-k">${escapeHtml(a.name)}</span>` +
    `<span class="chip-v">${text}</span></span>`;
}

/* Dragging one score onto another gives that student the better of the two,
 * for the makeup only they sat.  The same rule as a policy-wide substitution,
 * without inventing a policy-wide rule to describe one arrangement. */
function dropSubstitute(fromName, toName) {
  const stud = pickedStudent();
  if (!stud || fromName === toName) return;

  applyEdit('set_max', {
    email: stud.email,
    target: toName,
    ass_list: [...new Set([...studMaxOf(toName), fromName])],
  });
}

/* Every assignment a late penalty could act on -- not only the late ones, so
 * a penalty can be forgiven before it is incurred as readily as after, and
 * not the ones in categories with no penalty, where lateness is trivia. */
function lateGrid(graded) {
  // a student is asked about every score a penalty could act on, counted or
  // not: the one dropped today can count once the next score is typed
  const list = graded.ass_list.filter(
    (a) => a.late_counts && (a.submitted || a.late_days));
  if (!list.length) return '';

  const late = graded.late_dict || {};
  const summary = Object.entries(late)
    .filter(([, v]) => v && (v.days_used || v.penalty))
    .map(([name, v]) => `<span class="mini late-mini">
      <span class="mini-k">${escapeHtml(name)}</span>
      <span class="mini-v">${v.days_used} used · ${v.days_excused} excused${
        v.days_unexcused ? ` · <b>${v.days_unexcused} over</b>` : ''}</span>
      ${v.penalty ? `<span class="late-hit">${pct(v.penalty)}</span>` : ''}
    </span>`).join('');

  return `<div class="waive-row block">
    <span class="field-k">late <span class="sub">what it was, and what it
      cost — click to forgive one you were told was excused</span></span>
    <div class="grid">
      ${summary ? `<div class="mini-row">${summary}</div>` : ''}
      <div class="chips">${list.map(lateChip).join('')}</div>
    </div>
  </div>`;
}

function lateChip(a) {
  // waiving an assignment nulls its lateness as well -- the penalty follows
  // the waiver -- so "on time" would be describing a fact that no longer
  // applies to a grade
  if (a.waived) {
    return `<span class="chip late-c is-waived" title="${escapeHtml(
      a.name)} is waived, so its lateness is not counted either">` +
      `<span class="chip-k">${escapeHtml(a.name)}</span>` +
      `<span class="chip-v">forgiven</span></span>`;
  }

  const cls = a.late_waived ? 'late-c is-waived'
    : a.late_days ? 'late-c is-late' : 'late-c';

  // days are what the penalty counts, but "2d" hides whether that was two
  // minutes past a deadline or two whole days
  const exact = a.late_minutes ? ` = ${hhmm(a.late_minutes)}` : '';
  const value = a.late_waived ? 'forgiven'
    : a.late_days ? `${a.late_days}d${exact}`
      : a.late_minutes ? `0d${exact}` : 'on time';

  const inGrace = a.late_minutes && !a.late_days;

  const why = a.late_waived
    ? 'late penalty forgiven — click to count it again'
    : inGrace ? `${hhmm(a.late_minutes)} late, inside the grace period`
      : 'click to forgive any late penalty on this';

  return `<button type="button" class="chip ${cls}" data-late="${
    escapeHtml(a.name)}" title="${escapeHtml(why)}">` +
    `<span class="chip-k">${escapeHtml(a.name)}</span>` +
    `<span class="chip-v">${escapeHtml(value)}</span></button>`;
}

/* Whether a fold was open last time it was drawn.  toggle doesn't bubble,
 * so the listener that records this captures instead. */
function foldOpen(key) {
  return state.fold[key] ? ' open' : '';
}

document.addEventListener('toggle', (e) => {
  const key = e.target.getAttribute && e.target.getAttribute('data-fold');
  if (key === null || key === undefined) return;
  // a category opened by hand lists its scores one after another; a redraw
  // of one already open does not replay that
  if (e.target.open && !state.fold[key] && key.startsWith('cat:')) {
    e.target.classList.add('reveal');
  }
  state.fold[key] = e.target.open;
}, true);

/* Every step that moved this number, in order.  The question after a final
 * grade is always how it was arrived at, and a list of decisions answers it
 * where a number cannot. */
function auditLog(graded) {
  const list = graded.log_list || [];
  if (!list.length) return '';

  return `<details class="audit" data-fold="audit"${foldOpen('audit')}>
    <summary>computation log <span class="sub">${list.length} steps</span>
    </summary>
    <ol class="audit-list">${list.map((e) =>
      `<li class="ev ev-${escapeHtml(e.kind)}">` +
      `<span class="ev-k">${escapeHtml(e.kind)}</span>` +
      `${escapeHtml(e.text)}</li>`).join('')}</ol>
  </details>`;
}

/* the same wording python's audit log uses */
function hhmm(minutes) {
  const day = Math.floor(minutes / 1440);
  const hour = Math.floor((minutes % 1440) / 60);
  const min = minutes % 60;

  const part = [];
  if (day) part.push(`${day}d`);
  if (hour) part.push(`${hour}h`);
  if (min || !part.length) part.push(`${min}m`);
  return part.join('');
}

/* A category mean carries its late penalty inside it, so 78% could be a 78%
 * or an 86% with days against it.  This says which. */
function lateRow(graded) {
  const entries = Object.entries(graded.late_dict || {})
    .filter(([, v]) => v && (v.days_used || v.penalty));
  const dayList = Object.entries(graded.late_day_dict || {});

  if (!entries.length && !dayList.length) return '';

  const cat = entries.map(([name, v]) => `
    <span class="mini late-mini">
      <span class="mini-k">${escapeHtml(name)}</span>
      <span class="mini-v">${v.days_used} late ${plural(v.days_used, 'day')}
        · ${v.days_excused} excused${v.days_unexcused
          ? ` · <b>${v.days_unexcused} over</b>` : ''}</span>
      ${v.penalty ? `<span class="late-hit">${pct(v.penalty)}</span>` : ''}
    </span>`).join('');

  const each = dayList.map(([ass, d]) =>
    `<span class="mini"><span class="mini-k">${escapeHtml(ass)}</span>` +
    `<span class="mini-v">${d}d</span></span>`).join('');

  return `<div class="waive-row">
    <span class="field-k">late</span>
    <div class="stud-rows">
      ${cat ? `<div class="mini-row">${cat}</div>` : ''}
      ${each ? `<div class="mini-row dim">${each}</div>` : ''}
    </div>
  </div>`;
}

function plural(n, word) {
  return Number(n) === 1 ? word : `${word}s`;
}

/* The name the download will carry, worked out here so the link can say it
 * without grading the whole class to find out.  Python writes the file and
 * names it the same way; a test holds the two together. */
function studentFile(stud) {
  const safe = (text) => (String(text || '').replace(/[^a-zA-Z0-9-_]/g, '_')
    .replace(/^_+|_+$/g, '') || 'unknown');

  const last = safe(stud.last);
  const first = safe(stud.first);
  if (last === 'unknown' && first === 'unknown') {
    return `${safe(stud.email.split('@')[0])}.csv`;
  }
  return `${last}_${first}.csv`;
}

/* For an instructor, the same file --per_student writes: everything behind
 * one grade, which is what you attach to the email asking why it is what it
 * is.
 *
 * For the student whose grade it is, that file explains what is already on
 * the screen in front of them.  What they have and the page does not is their
 * own typing, so theirs is the sheet -- the one file that brings it back. */
function downloadStudentCsv() {
  const stud = pickedStudent();
  if (!stud) return;

  if (state.solo) return download(gradedCsv(), SHEET_NAME, 'text/csv');

  const res = toJs(state.api.student_csv(gradedCsv(), state.yaml, stud.email,
                                         state.name));
  if (!res.ok) return;
  download(res.csv, res.filename, 'text/csv');
}

/* How much the last edit moved this student.  Waiving one homework out of
 * fifteen shifts a grade by about a point, which reads as nothing happening
 * unless the page says what happened. */
function delta(stud, graded) {
  const seen = state.meanSeen[stud.email];
  state.meanSeen[stud.email] = graded.mean;

  // pyodide hands None across as undefined, so == null catches both
  if (seen == null || graded.mean == null
      || Math.abs(graded.mean - seen) < 1e-9) {
    return '';
  }

  const move = (graded.mean - seen) * 100;
  return `<span class="delta ${move > 0 ? 'up' : 'down'}" title="change `
    + 'from your last edit">' +
    `${move > 0 ? '▲' : '▼'} ${Math.abs(move).toFixed(1)}</span>`;
}

function studGrades(graded, form, stud) {
  const waived = new Set(
    ((form.waive_list || []).find((w) => w.email === stud.email) || {})
      .ass_list || []);

  const cell = ([k, v]) =>
    `<span class="mini"><span class="mini-k">${escapeHtml(k)}</span>` +
    `<span class="mini-v">${waived.has(k) ? 'waived' : pct(v)}</span></span>`;

  const cat = Object.entries(graded.cat_dict).map(cell).join('');
  const ass = Object.entries(graded.ass_dict).map(([k, v]) =>
    waived.has(k)
      ? `<span class="mini waived"><span class="mini-k">${escapeHtml(k)}` +
        `</span><span class="mini-v">waived</span></span>`
      : cell([k, v])).join('');

  return `<div class="stud-rows">
    ${cat ? `<div class="mini-row">${cat}</div>` : ''}
    <div class="mini-row dim">${ass}</div>
  </div>`;
}

function excuseRow(form, stud) {
  const late = form.cat_list.filter((c) => c.late);
  if (!late.length) return '';

  return `<div class="waive-row">
    <span class="field-k">extra late days</span>
    <div class="checks">${late.map((c) => {
      const off = ((c.late || {}).excuse_day_offset || {})[stud.email] || 0;
      return `<label class="f">${escapeHtml(c.name)}
        <input type="number" data-excuse="${escapeHtml(c.name)}" step="1"
          value="${off}"></label>`;
    }).join('')}</div>
  </div>`;
}

function drawWaiveList(form) {
  const row = [];

  for (const w of form.waive_list) {
    row.push({ email: w.email, kind: 'waived',
               what: w.ass_list.join(', '),
               undo: `waive:${w.email}` });
  }
  for (const w of form.waive_late_list) {
    row.push({ email: w.email, kind: 'late forgiven',
               what: w.ass_list.join(', '),
               undo: `waive_late:${w.email}` });
  }
  for (const s of (form.max_list || [])) {
    for (const [target, from] of Object.entries(s.target_dict || {})) {
      row.push({ email: s.email, kind: 'maximum',
                 what: `${target} = max(${[target, ...from].join(', ')})`,
                 undo: `max:${s.email}:${target}` });
    }
  }
  // an accommodation is an adjustment for one student like any other, and
  // was the one this list used to leave out
  for (const c of form.cat_list) {
    const offset = (c.late || {}).excuse_day_offset || {};
    for (const [email, days] of Object.entries(offset)) {
      row.push({ email, kind: 'extra late days',
                 what: `${days > 0 ? '+' : ''}${days} on ${c.name}`,
                 undo: `excuse:${email}:${c.name}` });
    }
  }

  // a note changes no grade, but it is the record of why one was changed,
  // and this list is where you go to find out what was done for whom
  for (const [email, note] of Object.entries(form.note_dict || {})) {
    row.push({ email, kind: 'note', what: note, undo: `note:${email}` });
  }

  // always present, so that "is there anything set for anyone?" is answered
  // by opening it rather than by noticing whether it exists
  $('waive-count').textContent = row.length === 1
    ? '1 adjustment' : `${row.length} adjustments`;

  if (!row.length) {
    return ($('waive-list').innerHTML =
      '<p class="empty">Nothing is set for any individual student.</p>');
  }

  $('waive-list').innerHTML =
    '<table class="waive-table"><tbody>' + row.map((w) => `<tr>
      <td><button type="button" class="link" data-goto="${
        escapeHtml(w.email)}">${escapeHtml(w.email)}</button></td>
      <td><span class="adj-k">${escapeHtml(w.kind)}</span></td>
      <td class="name">${escapeHtml(w.what)}</td>
      <td><button type="button" class="x" data-undo="${escapeHtml(w.undo)}"
        title="remove">&times;</button></td>
    </tr>`).join('') + '</tbody></table>';
}

/* one undo for every kind of adjustment, keyed by what it is */
function undoAdjustment(token) {
  const part = token.split(':');
  const kind = part[0];
  const email = part[1];

  if (kind === 'waive' || kind === 'waive_late') {
    return applyEdit('set_waive', { email, ass_list: [], field: kind });
  }
  if (kind === 'max') {
    return applyEdit('set_max', { email, target: part[2], ass_list: [] });
  }
  if (kind === 'excuse') {
    return applyEdit('set_excuse_offset',
                     { cat: part[2], email, days: 0 });
  }
  if (kind === 'note') {
    return applyEdit('set_note', { email, note: '' });
  }
}

function drawRosterFilter(form) {
  const n = form.email_list.length;
  $('roster-count').textContent = n ? `${n} students`
    : 'everyone in the csv';
  if (document.activeElement !== $('email-list')) {
    $('email-list').value = form.email_list.join('\n');
  }
}

/* ------------------------------------------------------------------ grades */

function clearGrades() {
  state.grades = null;
  $('inspect-panel').classList.add('no-grades');
  $('weight-table').innerHTML = '';
}

function runGrades() {
  // a student's sheet is an estimate: keep highest counts only what they
  // have entered (web.grade)
  const res = toJs(state.api.grade(gradedCsv(), state.yaml, state.name,
                                   !!state.sheet));

  if (!res.ok) {
    state.grades = null;
    $('inspect-panel').classList.add('no-grades');
    $('weight-table').innerHTML = '';
    $('messages').innerHTML += msgList([res.error], 'error');
    return;
  }

  state.grades = res;
  state.gradesCsv = gradedCsv();
  // the check already showed whatever the report said, and the report exists
  // to say what grading would -- so the overlap is by design, and showing it
  // twice reads as two problems
  const shownSet = new Set(((state.report || {}).warn_list) || []);
  $('messages').innerHTML += msgList(
    (res.warn_list || []).filter((s) => !shownSet.has(s)), 'warn');
  drawWeightTable();
  drawInspector();
  if (pickedStudent()) drawStudent(state.form);
  // the cards count what a category catches, which a new version group
  // changes only once it has been graded
  if (state.form && state.catKey !== gradedNames().join('\n')) {
    drawCategories(state.form);
  }
}

/* --------------------------------------------------------- the inspector */

const MODE_HINT = {
  final: 'The grade as it stands, with the score rules and late penalties ' +
         'applied.',
  raw: 'The same grade before drop-lowest / keep-highest and late ' +
       'penalties — what every score, weighted by its points, would give.',
  both: 'Before and after the policy, overlaid. The gap between them is ' +
        'what your score rules and late penalties did.',
};

function drawInspector() {
  const res = state.grades;
  if (!res) return;

  $('inspect-panel').classList.remove('no-grades');
  drawStats(res);
  drawLetterCount();

  if (!res.view_list.some((v) => v.key === state.view)) state.view = 'total';

  $('view').innerHTML = optGroup(res.view_list, 'total', 'overall') +
    optGroup(res.view_list, 'category', 'categories') +
    optGroup(res.view_list, 'assignment', 'assignments');
  $('view').value = state.view;

  const pair = res.value_dict[state.view] || { final: [], raw: null };
  const hasRaw = !!pair.raw;
  const mode = hasRaw ? state.mode : 'final';

  // an assignment has no policy of its own, so the toggle would be a lie
  [...$('mode').children].forEach((b) => {
    const m = b.getAttribute('data-mode');
    b.disabled = !hasRaw && m !== 'final';
    b.classList.toggle('on', m === mode);
  });

  $('mode-hint').textContent = hasRaw ? MODE_HINT[mode]
    : 'A single assignment has no drops or late penalties of its own — ' +
      'those apply across a category, so there is nothing to compare here.';

  drawChart(pair, mode);
}

function drawStats(res) {
  $('stats').innerHTML = `<div class="stats">
    <div class="stat"><span class="k">students</span>
      <span class="v">${res.n_student}</span></div>
    <div class="stat"><span class="k">mean</span>
      <span class="v">${pct(res.mean_avg)}</span></div>
    <div class="stat"><span class="k">median</span>
      <span class="v">${pct(res.mean_median)}</span></div>
  </div>`;
}

function optGroup(viewList, kind, label) {
  const list = viewList.filter((v) => v.kind === kind);
  if (!list.length) return '';
  return `<optgroup label="${label}">` + list.map((v) =>
    `<option value="${escapeHtml(v.key)}">${escapeHtml(v.label)}</option>`
  ).join('') + '</optgroup>';
}

function studentNames() {
  return ((state.grades || {}).student_list || []).map((s) =>
    [s.first, s.last].filter(Boolean).join(' ') || s.email);
}

function bin(values) {
  return toJs(state.api.bin_values(JSON.stringify(values),
                                   JSON.stringify(studentNames()), N_BIN));
}

const COLOR = { final: '#1f5fa9', raw: '#c98b2e' };

function drawChart(pair, mode) {
  if (!window.Plotly) {
    $('chart').innerHTML =
      '<p class="empty">The chart library is still loading…</p>';
    return void setTimeout(() => drawChart(pair, mode), 400);
  }

  const traceList = [];
  if (mode === 'final' || mode === 'both') {
    traceList.push(trace(bin(pair.final), 'after policy', COLOR.final));
  }
  if ((mode === 'raw' || mode === 'both') && pair.raw) {
    traceList.push(trace(bin(pair.raw), 'before policy', COLOR.raw));
  }

  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const ink = dark ? '#e8eaed' : '#1a1d21';
  const line = dark ? '#333940' : '#dfe3e8';

  const shapes = [];
  const annotations = [];
  // which cutoff each line is, by its index in thresh_list
  state.cutList = [];
  if (state.view === 'total') {
    (state.grades.thresh_list || []).forEach((t, i) => {
      if (t.perc <= 0 || t.perc > 1) return;
      state.cutList.push(i);
      shapes.push({
        type: 'line', x0: t.perc, x1: t.perc, yref: 'paper', y0: 0, y1: 1,
        line: { color: line, width: 1, dash: 'dot' },
      });
      annotations.push({
        x: t.perc, y: 1, yref: 'paper', text: t.letter, showarrow: false,
        yanchor: 'bottom', font: { size: 10, color: ink }, opacity: .75,
      });
    });
  }

  const gd = $('chart');
  Plotly.react(gd, traceList, {
    barmode: 'overlay',
    bargap: .06,
    margin: { l: 46, r: 14, t: 24, b: 42 },
    height: 340,
    paper_bgcolor: 'rgba(0,0,0,0)',
    plot_bgcolor: 'rgba(0,0,0,0)',
    font: { color: ink, size: 12 },
    xaxis: { title: { text: 'grade' }, tickformat: '.0%',
             gridcolor: line, zerolinecolor: line },
    yaxis: { title: { text: 'students' }, gridcolor: line,
             zerolinecolor: line, rangemode: 'tozero' },
    showlegend: mode === 'both',
    legend: { orientation: 'h', y: 1.12, x: 0 },
    shapes,
    annotations,
    hovermode: 'closest',
  }, { displayModeBar: false, responsive: true }).then(() => {
    // a resize redraws the plot without coming through here
    if (!gd.cutBound) {
      gd.on('plotly_afterplot', placeCutHandle);
      gd.cutBound = true;
    }
    drawCutHandle();
  });
}

function trace(hist, name, color) {
  const x = [];
  const y = [];
  const custom = [];

  for (let i = 0; i < hist.count_list.length; i++) {
    const lo = hist.edge_list[i];
    const hi = hist.edge_list[i + 1];
    x.push((lo + hi) / 2);
    y.push(hist.count_list[i]);

    // the names are the reason this is binned in python at all
    const list = hist.who_list[i];
    custom.push([
      `${(lo * 100).toFixed(1)}–${(hi * 100).toFixed(1)}%`,
      list.length > 12
        ? list.slice(0, 12).join('<br>') + `<br>…and ${list.length - 12} more`
        : list.join('<br>'),
    ]);
  }

  return {
    type: 'bar', x, y, name,
    width: (hist.edge_list[1] - hist.edge_list[0]) || .05,
    marker: { color, line: { width: 0 } },
    opacity: .8,
    customdata: custom,
    hovertemplate: '<b>%{customdata[0]}</b> · %{y} students' +
      '<br>%{customdata[1]}<extra></extra>',
  };
}

/* ------------------------------------------------------ dragging a cutoff */

/* The letter lines on the overall grade are handles, since a cutoff is
 * decided by looking at this chart.  A drag moves the line and its cutoff's
 * input together, snapped to CUT_STEP and held between its neighbours, and
 * commits once, on release, through the edit typing the cutoff makes. */

const CUT_STEP = .005;

/* the strip above the plot, where the letter sits, grabs the line too */
const CUT_LABEL_PX = 18;

function drawCutHandle() {
  if (!state.grades) return;
  const list = state.grades.thresh_list;
  $('cut-layer').innerHTML = state.cutList.map((i, k) =>
    `<div class="cut-handle" data-cut="${k}" title="drag to move the ${
      escapeHtml(list[i].letter)} cutoff"></div>`).join('') +
    '<div class="cut-tip" hidden></div>';
  placeCutHandle();
}

/* Read from the drawn lines rather than from the grades, so a line held
 * mid-drag keeps its handle under the pointer. */
function placeCutHandle() {
  const gd = $('chart');
  const full = gd._fullLayout;
  if (!full || !full.xaxis || !gd.layout.shapes) return;
  const size = full._size;
  $('cut-layer').querySelectorAll('.cut-handle').forEach((el) => {
    const shape = gd.layout.shapes[Number(el.dataset.cut)];
    if (!shape) return;
    el.style.left = `${size.l + full.xaxis.l2p(shape.x0)}px`;
    el.style.top = `${size.t - CUT_LABEL_PX}px`;
    el.style.height = `${size.h + CUT_LABEL_PX}px`;
  });
}

/* the letter perc_to_letter gives, float_bonus included, so a student
 * sitting on a cutoff lands on the same side of it here */
function letterFor(perc, threshList) {
  const t = threshList.find((row) => perc + 1e-8 >= row.perc);
  return t ? t.letter : null;
}

function startCut(e) {
  const el = e.target.closest('.cut-handle');
  if (!el || e.button > 0 || !state.grades) return;
  e.preventDefault();

  const gd = $('chart');
  const k = Number(el.dataset.cut);
  const i = state.cutList[k];
  const list = state.grades.thresh_list;
  const range = gd._fullLayout.xaxis.range.slice();

  // in whole steps: strictly between the neighbours (highest first, so the
  // one above is i - 1), no higher than 100%, and on the plot
  const above = i > 0 ? list[i - 1].perc : 1 + CUT_STEP;
  const below = i + 1 < list.length ? list[i + 1].perc : 0;
  const lo = Math.max(Math.floor(below / CUT_STEP + 1e-6) + 1,
                      Math.ceil(range[0] / CUT_STEP - 1e-6));
  const hi = Math.min(Math.ceil(above / CUT_STEP - 1e-6) - 1,
                      Math.floor(range[1] / CUT_STEP + 1e-6),
                      Math.round(1 / CUT_STEP));

  state.cutDrag = { el, k, i, list, lo, hi, perc: list[i].perc, frame: 0,
                    pointer: e.pointerId, x0: e.clientX, moved: false };
  el.setPointerCapture(e.pointerId);
  el.classList.add('on');

  // the axis is held still while a line moves on it, and the bar labels
  // stay out of the way
  Plotly.Fx.unhover(gd);
  Plotly.relayout(gd, { 'xaxis.range': range, hovermode: false });
}

function moveCut(e) {
  const drag = state.cutDrag;
  if (!drag) return;

  // a click is not a drag, and neither is the hand settling on the line
  if (!drag.moved && Math.abs(e.clientX - drag.x0) < 3) return;
  drag.moved = true;
  // neighbours closer than a step leave nowhere to go
  if (drag.lo > drag.hi) return;

  // by how far the pointer has moved, so grabbing the line off-centre
  // does not jump it to the pointer
  const xaxis = $('chart')._fullLayout.xaxis;
  const shift = (e.clientX - drag.x0) / (xaxis.l2p(1) - xaxis.l2p(0));
  const n = Math.round((drag.list[drag.i].perc + shift) / CUT_STEP);

  drag.perc = Math.round(
    Math.min(drag.hi, Math.max(drag.lo, n)) * CUT_STEP * 1e6) / 1e6;

  if (!drag.frame) drag.frame = requestAnimationFrame(() => drawCut(drag));
}

function drawCut(drag) {
  drag.frame = 0;
  const { k, i, list, perc } = drag;
  Plotly.relayout($('chart'), {
    [`shapes[${k}].x0`]: perc, [`shapes[${k}].x1`]: perc,
    [`annotations[${k}].x`]: perc,
  });

  const input = document.querySelector(
    `#thresh-list [data-thresh="${i}"][data-k="perc"]`);
  if (input) input.value = Math.round(perc * 1000) / 10;

  // moving a cutoff only ever moves students across that one line, between
  // its letter and the one below it
  const moved = list.map((t, j) => (j === i ? { ...t, perc } : t));
  const n = state.grades.mean_list.filter(
    (m) => letterFor(m, list) !== letterFor(m, moved)).length;
  const mine = list[i].letter;
  const next = i + 1 < list.length ? list[i + 1].letter : '–';
  const [from, to] = perc > list[i].perc ? [mine, next] : [next, mine];

  const tip = $('cut-layer').querySelector('.cut-tip');
  tip.hidden = false;
  tip.innerHTML = `<b>${escapeHtml(mine)}</b> from ${
    (perc * 100).toFixed(1)}%<br>` + (n
    ? `${n} student${n === 1 ? '' : 's'} ${escapeHtml(from)} → ${
      escapeHtml(to)}`
    : 'no student changes letter');

  const left = parseFloat(drag.el.style.left);
  const flip = left + tip.offsetWidth + 14 > $('cut-layer').offsetWidth;
  tip.style.left = `${flip ? left - tip.offsetWidth - 10 : left + 10}px`;
  tip.style.top = `${parseFloat(drag.el.style.top) + CUT_LABEL_PX + 4}px`;
}

/* Release commits, through the inputs the drag has been writing to; a drag
 * that ends where it began, or is cancelled, puts the chart back. */
function endCut(keep) {
  const drag = state.cutDrag;
  if (!drag) return;
  state.cutDrag = null;
  if (drag.frame) cancelAnimationFrame(drag.frame);
  if (drag.el.hasPointerCapture(drag.pointer)) {
    drag.el.releasePointerCapture(drag.pointer);
  }

  const input = document.querySelector(
    `#thresh-list [data-thresh="${drag.i}"][data-k="perc"]`);
  if (keep && drag.perc !== drag.list[drag.i].perc && input) {
    input.value = Math.round(drag.perc * 1000) / 10;
    return applyEdit('set_grade_thresh', { thresh_list: threshFromForm() });
  }
  if (input) input.value = Math.round(drag.list[drag.i].perc * 1000) / 10;
  drawInspector();
}

$('cut-layer').addEventListener('pointerdown', startCut);
$('cut-layer').addEventListener('pointermove', moveCut);
$('cut-layer').addEventListener('pointerup', () => endCut(true));
$('cut-layer').addEventListener('pointercancel', () => endCut(false));
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.cutDrag) endCut(false);
});

/* --------------------------------------------------------- files & export */

/* Whether there is work in the page that exists nowhere else.
 *
 * Three things want the answer: the save button's "unsaved changes", the
 * exit guard, and the student example, which is the one button that
 * replaces the file being edited.
 *
 * A saved document is not at risk, and a seed the page wrote by itself and
 * nobody has touched is not work -- warning about either is how a guard
 * teaches people to click through it. */
function isDirty() {
  // nothing written is nothing to lose: a student waiting on the policy file
  // their instructor sent has no work in the page to be warned about
  if (!state.yaml) return false;
  if (state.yaml === state.savedYaml) return false;
  if (state.savedYaml === null && state.yaml === state.seedYaml) return false;
  return true;
}

/* An anchor download reports nothing back: not that it succeeded, and not
 * that the reader cancelled a save dialog.  So this is the page believing it
 * did what it was told, which is the better bet -- browsers save without
 * asking by default, and a guard that can never be satisfied is one nobody
 * gets past twice. */
function markSaved(text) {
  state.savedYaml = text;
}

function fileOf(key) {
  if (key === 'csv') {
    // a student's scores live in this file and nowhere else -- their policy
    // holds the adjustments they claimed, not the marks they got -- so what
    // is offered is the sheet with what they typed in it.  dropped back next
    // time alongside the policy it is a gradebook of one, which is read as
    // their own grade, so saving it is how a term's typing survives
    return [state.solo ? gradedCsv() : state.csv, state.name, 'text/csv'];
  }
  if (key === 'yaml') {
    return [state.yaml, state.policyName, 'text/yaml'];
  }
  // built on the spot rather than held: it is a view of the policy above it,
  // and a stale copy of that would be worse than none.  A policy that will
  // not grade the class has nothing for the class's copy to agree with, which
  // is the whole of what it is for, so it is refused rather than written
  if (key === 'public') {
    const res = toJs(state.api.student_policy(state.csv, state.yaml,
                                              state.name));
    if (!res.ok) {
      showPickError(res.error);
      return null;
    }
    return [res.yaml, res.filename, 'text/yaml'];
  }
  if (key === 'canvas') {
    return [state.canvasText, state.canvasName, 'text/csv'];
  }
  return null;
}

/* The bar: what is loaded, and a save button for each file worth keeping,
 * each saying what it is for.  Nothing is kept between visits, so these are
 * the only way any of it outlives the tab.
 *
 * The file behind a button is made when it is clicked rather than held on
 * the element: a long-lived blob url has to be revoked when the page
 * redraws, which happens on every edit, and the content is always current
 * for the same reason. */
function drawFiles() {
  const loaded = !!state.csv;
  $('savebar').hidden = !loaded;
  $('head-toggle').hidden = !loaded;
  drawHead();
  if (!loaded) return ($('files').innerHTML = '');

  // a student's sheet is no file they made or keep, so it goes unnamed
  $('savebar-src').innerHTML = '<span class="savebar-name">'
    + `${escapeHtml(state.sheet ? 'your grade' : state.name)}</span>`
    + '<span class="savebar-facts">'
    + `${escapeHtml(state.facts || '')}</span>`;
  $('undo').disabled = !state.undoList.length;
  $('redo').disabled = !state.redoList.length;

  const part = [];

  // a student has nothing to save: what they type, days late and
  // adjustments included, is kept in this browser (storeStudentWork).  no
  // row either for a file that does not exist yet
  if (state.yaml && !state.solo) {
    part.push(fileRow({
      key: 'yaml', label: 'Save policy', name: state.policyName,
      primary: true,
      dirty: isDirty() ? 'unsaved changes'
        : state.yaml === state.savedYaml ? 'saved' : '',
      tag: 'private',
      note: 'the whole policy; names students, so keep it',
    }));
  }

  // students get the policy only as a link: the same policy with every
  // student taken out, built when asked for so it cannot go stale
  if (state.grades && !state.solo) part.push(studentLinkRow());

  if (state.canvasText && !state.sourceIsCanvas) {
    part.push(fileRow({
      key: 'canvas', label: 'Save', name: state.canvasName,
      note: 'your canvas gradebook, to merge grades back into',
    }));
  }

  $('files').innerHTML = part.join('');
}

/* One file in the bar.
 *
 * Args:
 *   row (object): {key, label, name, primary?, dirty?, tag?, note?} -- key
 *     is what fileOf builds; dirty is the unsaved / saved word; tag is
 *     'private' or 'public', which file to keep and which to hand out
 */
function fileRow(row) {
  const dirty = row.dirty
    ? `<span class="save-state${
      ['saved', 'kept in this browser'].includes(row.dirty) ? ''
        : ' is-dirty'}">`
      + `${escapeHtml(row.dirty)}</span>` : '';
  const tag = row.tag
    ? `<span class="file-tag is-${row.tag}">${row.tag}</span>` : '';
  return `<div class="file-row is-${row.key}">`
    + `<button type="button" data-file="${row.key}" class="small`
    + `${row.primary ? '' : ' secondary'}">${escapeHtml(row.label)}</button>`
    + `<span class="file-name">${escapeHtml(row.name)}</span>${dirty}${tag}`
    + (row.note ? `<span class="file-note">${escapeHtml(row.note)}</span>`
      : '')
    + '</div>';
}

/* The intro and drop box are for arriving.  Once a file is in, they fold
 * away so the controls start at the top, and the toggle brings them back. */
function drawHead() {
  const shut = !!state.csv && !state.headOpen;
  document.body.classList.toggle('head-shut', shut);
  const btn = $('head-toggle');
  btn.textContent = shut ? 'show the intro and examples' : 'hide the intro';
  btn.setAttribute('aria-expanded', String(!shut));
}

/* The canvas template is the gradebook canvas exported: grades are merged
 * back into it by SIS user id, which is the only thing the two files share.
 * When the file being graded is itself a canvas export, it is already the
 * template and the box says so rather than asking again. */
function drawCanvasDrop() {
  const box = $('canvas-drop');
  const set = !!state.canvasText;

  box.classList.toggle('is-set', set);

  if (!set) {
    $('canvas-drop-msg').textContent = 'Drop your canvas gradebook here';
    $('canvas-drop-sub').innerHTML =
      'Grades &rsaquo; Export — canvas matches students by its own SIS user ' +
      'id, which only that file carries. ' +
      '<button type="button" id="canvas-browse" class="link">choose a ' +
      'file</button>';
    return;
  }

  $('canvas-drop-msg').innerHTML =
    `<span class="tick">&check;</span> canvas template set`;
  $('canvas-drop-sub').innerHTML =
    `<code>${escapeHtml(state.canvasName)}</code>` +
    (state.sourceIsCanvas
      ? ' — the file you are grading is a canvas export, so it is the '
        + 'template too. '
      : ' ') +
    '<button type="button" id="canvas-browse" class="link">use a different ' +
    'file</button>';
}

/* this box has its own error line, which is where its own trouble belongs */
function takeCanvasFile(file) {
  readText(file)
    .then((text) => setCanvasTemplate(file.name, text))
    .catch((err) => ($('canvas-hint').textContent = err.message));
}

function setCanvasTemplate(name, text) {
  const info = toJs(state.api.load_csv(text, name));
  if (!info.ok || info.source !== 'canvas') {
    $('canvas-hint').textContent = info.ok
      ? `${name} is not a canvas gradebook export — it has no SIS user id `
        + 'column to match students by.'
      : info.error;
    return;
  }
  state.canvasText = text;
  state.canvasName = name;
  drawCanvasDrop();
  drawFiles();
  drawExport();
}

/* Each export wants different things of you -- a canvas gradebook to merge
 * into, a term code and CRNs, or nothing at all -- and three sets of inputs
 * on screen at once left it unclear which belonged to which.  So: pick the
 * one you are doing, and see only what it asks for. */
const EXPORT_MODE_TUP = ['grades', 'canvas', 'banner'];

function drawExport() {
  drawCanvasDrop();

  const ready = !!state.grades;
  $('export-mode').hidden = !ready;
  EXPORT_MODE_TUP.forEach((mode) =>
    ($(`export-pane-${mode}`).hidden = true));

  if (!ready) {
    $('export-hint').hidden = false;
    $('export-hint').textContent =
      'Exports appear once the policy grades cleanly.';
    return;
  }
  $('export-hint').hidden = true;

  Array.from($('export-mode').children).forEach((el) =>
    el.classList.toggle('on', el.dataset.mode === state.exportMode));
  $(`export-pane-${state.exportMode}`).hidden = false;

  // the canvas tab stays reachable with no template set -- the drop zone
  // that sets one lives inside it.  the export button is what waits
  const canCanvas = !!state.canvasText;
  $('dl-canvas').disabled = !canCanvas;
  $('dl-canvas').classList.toggle('secondary', !canCanvas);
  $('canvas-hint').textContent = canCanvas
    ? 'The canvas export merges these grades into your canvas gradebook by '
      + 'SIS user id, scaled to 100 so canvas does not round them.'
    : 'Drop the gradebook canvas exported to enable this.';

  // a CRN box per section the gradebook names, redrawn with the panel so a
  // re-exported gradebook with a new section gets one
  drawBannerCrn();
}

function setExportMode(mode) {
  state.exportMode = mode;
  drawExport();
  if (mode === 'banner') $('term-code').focus();
}

/* A CRN names one section, and the gradebook already knows which sections it
 * covers -- so ask for a CRN next to each one rather than have the whole set
 * typed into a box and sorted out at import time.  A gradebook with no
 * section column falls back to that older way, which still works. */
function drawBannerCrn() {
  const secList = state.sectionList || [];
  // the boxes hold what the user typed, so rebuild only when the sections
  // themselves change -- a re-render must not empty them
  const key = JSON.stringify(secList);
  if (key === state.bannerKey) return;
  state.bannerKey = key;

  $('banner-crn').innerHTML = secList.length
    ? secList.map((sec, idx) =>
      `<div class="field"><label class="f banner-sec" for="crn-${idx}"
        >${escapeHtml(sec)}</label
      ><input type="text" id="crn-${idx}" class="crn" size="8"
        inputmode="numeric" placeholder="12345"
        data-section="${escapeHtml(sec)}"></div>`).join('')
    : '<div class="field"><label class="f" for="crn-list">CRNs</label>' +
      '<input type="text" id="crn-list" placeholder="12345 67890" ' +
      'size="18"></div>';

  $('banner-note').className = 'hint';
  $('banner-note').textContent = secList.length
    ? 'Banner matches a row only when its CRN, term code and 9‑digit ' +
      'student id all line up. Each section carries its own CRN, so one ' +
      'import covers the course; a section left blank is left out.'
    : 'Banner matches a row only when its CRN, term code and 9‑digit ' +
      'student id all line up. This gradebook names no sections, so every ' +
      'CRN rides along in its own column — Banner is told which to match at ' +
      'import time and discards the rest.';
}

/* Banner will only match a row when its CRN, term code and student id all
 * line up, so it needs the two that a gradebook cannot know. */
function runBanner() {
  const term = $('term-code').value.trim();

  // an object is one CRN per row, a list is every CRN on every row.  which
  // is sent says which the page just asked for
  let crn;
  if ((state.sectionList || []).length) {
    crn = {};
    document.querySelectorAll('#banner-crn input.crn').forEach((el) => {
      const value = el.value.trim();
      if (value) crn[el.dataset.section] = value;
    });
  } else {
    crn = $('crn-list').value.split(/[\s,]+/).filter(Boolean);
  }

  const res = toJs(state.api.banner_export(
    state.csv, state.yaml, term, JSON.stringify(crn), state.name,
    $('banner-trim').checked));

  const note = $('banner-note');
  if (!res.ok) {
    note.className = 'error';
    note.textContent = res.error;
    return;
  }

  // a section nobody gave a CRN is a warning, not a failure: the workbook is
  // still the one to upload, minus those students
  note.className = res.warn_list.length ? 'error' : 'hint';
  note.textContent = [`${res.n_row} rows written.`]
    .concat(res.warn_list).join(' ');
  downloadBytes(res.xlsx_b64, stamped('banner', 'xlsx'),
                'application/vnd.openxmlformats-officedocument.' +
                'spreadsheetml.sheet');
}

function stamped(stem, ext) {
  return `${stem}_${new Date().toISOString().slice(0, 10)}.${ext}`;
}

/* ---------------------------------------------------------- student link

 * The posted policy as a link instead of a file.  A student given a file has
 * to find this page, drop it here and keep a csv to resume; a link carries
 * the same text in its hash, compressed, and opens straight onto the score
 * sheet.  The hash never leaves the browser -- it is not sent with the page
 * request -- so the link is exactly as private as the file. */

const LINK_KEY = 'student';

/* Their typing is kept in this browser, under a hash of the policy text it
 * was typed against: a new posted policy is a new sheet, while reopening the
 * link -- or dropping the same file -- finds the old one. */
const STORE_PREFIX = 'finalgrade.student.';

/* the compressed policy in this page's hash, or null when there is none */
function studentLinkCode() {
  const m = location.hash.match(new RegExp(`^#${LINK_KEY}=([\\w-]+)$`));
  return m ? m[1] : null;
}

/* Before python loads, so a student never sees the instructor's half of the
 * page arrive and then vanish. */
function markStudentLink() {
  document.body.classList.toggle('student-link', studentLinkCode() !== null);
}

async function encodePolicy(text) {
  const stream = new Blob([text]).stream()
    .pipeThrough(new CompressionStream('deflate-raw'));
  const buf = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = '';
  for (const b of buf) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function decodePolicy(code) {
  const b64 = code.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const buf = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const stream = new Blob([buf]).stream()
    .pipeThrough(new DecompressionStream('deflate-raw'));
  return new Response(stream).text();
}

/* The student's way in by link: the same door a dropped policy goes
 * through, so the two cannot disagree about what a student sees. */
async function openStudentLink() {
  const code = studentLinkCode();
  if (code === null) return;

  let text;
  try {
    text = await decodePolicy(code);
  } catch (err) {
    document.body.classList.remove('student-link');
    return showPickError('This student link is damaged, perhaps cut short '
      + 'when it was pasted. Ask your instructor for it again.');
  }

  useStudentYaml(NAME_PUBLIC, text);
  // a policy that will not open leaves the page needing the drop box back
  if (!state.sheet) document.body.classList.remove('student-link');
}

/* one more row of the files line, beside the policy it encodes */
function studentLinkRow() {
  return '<div class="file-row is-public"><button type="button" '
    + 'class="small" id="student-link">Copy student link</button>'
    + '<span class="file-tag is-public">public</span>'
    + '<span class="file-note">post it for the class. It holds your policy '
    + 'only, never scores or names: each student enters their own scores. '
    + 'Student-specific adjustments (waivers, extra late days, notes) are '
    + 'left out too.</span></div>';
}

/* The link is shown as well as copied: a clipboard the browser refuses is
 * otherwise a button that did nothing, and a link the instructor can see is
 * one they can open to check before posting it. */
async function copyStudentLink(button) {
  const part = fileOf('public');
  if (!part) return;

  const url = new URL(location.href);
  url.search = '';
  url.hash = `${LINK_KEY}=${await encodePolicy(part[0])}`;
  const link = url.toString();

  let copied = false;
  try {
    await navigator.clipboard.writeText(link);
    copied = true;
  } catch (err) {
    // no clipboard: the box below is selected for copying by hand
  }

  const row = button.closest('.file-row');
  let box = row.querySelector('.student-link-url');
  if (!box) {
    box = document.createElement('input');
    box.className = 'student-link-url';
    box.readOnly = true;
    box.setAttribute('aria-label', 'student link');
    row.appendChild(box);
  }
  box.value = link;
  button.textContent = copied ? 'copied student link' : 'copy student link';
  if (!copied) box.select();
}

/* A short, stable hash of the policy text, to key storage by.  Not for
 * security: it only has to tell one posted policy from another (cyrb53). */
function textHash(text) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507)
    ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507)
    ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/* Storage can be missing, full or refused outright (private windows, some
 * embedded browsers), and the page has to work the same without it. */
function storeGet(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch (err) {
    return null;
  }
}

function storeSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (err) {
    return false;
  }
}

function storeDrop(key) {
  try {
    localStorage.removeItem(key);
  } catch (err) {
    // nothing kept is nothing to forget
  }
}

/* whether a write would take, without keeping anything */
function storeWorks() {
  const ok = storeSet(STORE_PREFIX + 'probe', 1);
  storeDrop(STORE_PREFIX + 'probe');
  return ok;
}

/* only the entries that can be what the boxes hold */
function numberDict(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

/* What this browser kept for this policy, put back as if typed again.
 * Adjustments the student made live in their copy of the policy, so that is
 * kept too, beside the text it was edited from. */
function resumeStudentWork(text) {
  if (!state.sheet) return;
  state.studentKey = STORE_PREFIX + textHash(text);
  state.studentBase = text;
  state.stored = storeWorks();

  const saved = storeGet(state.studentKey);
  // nothing to restore: the input step it already shows is the start
  if (!saved || typeof saved !== 'object') return drawStudent(state.form);

  state.whatIf = numberDict(saved.whatIf);
  state.whatIfDay = numberDict(saved.whatIfDay);
  state.gsLast = saved.gs && typeof saved.gs === 'object' ? saved.gs : null;
  if (typeof saved.yaml === 'string' && saved.yaml) setYaml(saved.yaml);
  // somebody who has been here before has nothing to paste first
  state.step = 'results';
  refresh();
}

/* Called after every redraw.  Nothing typed is nothing stored, so a student
 * who clears their sheet leaves nothing behind in the browser either. */
function storeStudentWork() {
  if (!state.studentKey || !state.sheet) return;

  const yaml = state.yaml !== state.studentBase ? state.yaml : null;
  if (!Object.keys(state.whatIf).length
      && !Object.keys(state.whatIfDay).length && !yaml) {
    storeDrop(state.studentKey);
    state.stored = storeWorks();
    return;
  }

  state.stored = storeSet(state.studentKey, {
    whatIf: state.whatIf, whatIfDay: state.whatIfDay, yaml,
    gs: state.gsLast, time: Date.now(),
  });
  // kept is not at risk, so the exit guard has nothing to stop them over
  if (state.stored && yaml) markSaved(state.yaml);
}

/* Forgets everything kept for this policy -- scores, days late, and any
 * adjustments -- and starts the sheet again from the posted policy. */
function clearStudentWork() {
  if (!confirm('Clear every score, day late and adjustment you have entered '
    + 'for this policy? This cannot be undone.')) return;
  storeDrop(state.studentKey);
  state.whatIf = {};
  state.whatIfDay = {};
  state.gsLast = null;
  state.gsOpen = false;
  state.step = 'input';
  gsImportReset();
  setYaml(state.studentBase);
  state.savedYaml = state.studentBase;
  refresh();
}

/* Who the card is about, said once.  A blank sheet's student is "you", with
 * no name, which would otherwise be printed as name and email both. */
function studHeadName(stud) {
  const name = [stud.first, stud.last].filter(Boolean).join(' ');
  if (state.solo && !name && stud.email === 'you') return '';
  return `<span class="stud-name">${escapeHtml(name || stud.email)}</span>`
    + (name ? `<span class="stud-email">${escapeHtml(stud.email)}</span>`
      : '');
}

/* ---------------------------------------------------- gradescope import */

/* A student's own course page on Gradescope, pasted or dropped as a saved
 * .html, fills their sheet in: scores into state.whatIf, days late into
 * state.whatIfDay.  Only assignments the page has a score for are written
 * over; everything else keeps what was typed.  The page is read by
 * finalgrade.gs_page.
 *
 * On a sheet this is the input step: the paste box and a way to skip it.
 * Once there are results it folds to one line (gsBarHtml), with the box
 * one click away. */
function drawGsImport() {
  const el = $('gs-import');
  el.hidden = !state.solo || !state.yaml;
  if (el.hidden) return;

  const input = state.sheet && state.step === 'input';
  if (!el.firstElementChild) {
    el.innerHTML = `<div class="gs-box" id="gs-box">
      <p class="gs-lead"><strong>Fill this in from Gradescope.</strong>
        Open your course on Gradescope, press Ctrl+A then Ctrl+C (Cmd on a
        Mac), then click below and paste.</p>
      <textarea id="gs-paste" class="gs-paste" rows="2" spellcheck="false"
        aria-label="paste your Gradescope page here"
        placeholder="click here, then paste (Ctrl+V, or Cmd+V)"></textarea>
      <p class="hint gs-narrow">Works best on a laptop: copying a whole page
        is hard on a phone.</p>
      <details class="gs-what">
        <summary>what should I copy?</summary>
        ${gsMockHtml()}
      </details>
      <div id="gs-result" class="gs-result" aria-live="polite"></div>
      <p class="gs-or" id="gs-or">or <button type="button" class="secondary"
        id="gs-manual">Enter grades manually</button></p>
      <p class="gs-or" id="gs-back" hidden><button type="button"
        class="link" id="gs-cancel">back to my results</button></p>
    </div>
    <div class="gs-bar" id="gs-bar"></div>`;
  }

  const open = input || state.gsOpen;
  $('gs-box').hidden = !open;
  $('gs-or').hidden = !input;
  $('gs-back').hidden = input || !state.gsOpen;
  $('gs-bar').hidden = input;
  if (!input) $('gs-bar').innerHTML = gsBarHtml();
  $('stud-card').hidden = input;
}

/* The input step, folded: where the scores came from, the paste's details
 * out of the way, and the one place to start again.  Also the one place
 * that says a private window keeps nothing. */
function gsBarHtml() {
  const g = state.gsLast;
  const lists = g ? gsListHtml(g) : '';
  const said = g
    ? `Filled in ${g.n} of ${g.n_policy} from your Gradescope page`
    : state.sheet ? 'Entering scores by hand' : `Scores from ${state.name}`;
  const again = g ? 'paste again' : 'paste from Gradescope';
  const typed = Object.keys(state.whatIf).length
    || Object.keys(state.whatIfDay).length || state.yaml !== state.studentBase;
  const clear = state.studentKey && typed
    ? ' · <button type="button" class="link" id="store-clear">clear my '
      + 'scores</button>' : '';
  const keep = state.studentKey && !state.stored
    ? '<p class="hint gs-keep">This browser keeps nothing (a private '
      + 'window?), so your scores go when this tab closes.</p>' : '';

  return `<p class="gs-bar-line">${escapeHtml(said)}${lists
    ? ' · <button type="button" class="link" id="gs-details" '
      + `aria-expanded="${state.gsDetail ? 'true' : 'false'}">details`
      + '</button>' : ''} · <button type="button" class="link"
      id="gs-again">${again}</button>${clear}</p>
    ${lists && state.gsDetail ? `<div class="gs-detail">${lists}</div>` : ''}
    ${keep}`;
}

/* A sketch of the page to copy, with made-up rows: the course's main page,
 * where every assignment is listed with its status. */
function gsMockHtml() {
  return `<div class="gs-mock" role="img" aria-label="a sketch of the
    Gradescope course page: a table of assignments, each with a name, a
    status and its dates">
    <div class="gs-mock-head">Your course on Gradescope</div>
    <table>
      <thead><tr><th>Name</th><th>Status</th><th>Released · Due</th></tr>
      </thead>
      <tbody>
        <tr><th><u>hw1</u></th><td>62.0 / 64.0</td>
          <td>Sep 12 · Sep 19</td></tr>
        <tr><th><u>hw2</u></th><td>45.0 / 50.0<span class="gs-mock-late">1
          Day, 2 Hours Late</span></td><td>Sep 19 · Sep 26</td></tr>
        <tr><th>quiz1</th><td><span class="gs-mock-dot"></span>No
          Submission</td><td>Sep 22 · Sep 29</td></tr>
        <tr><th><u>hw3</u></th><td>Submitted</td>
          <td>Sep 26 · Oct 03</td></tr>
      </tbody>
    </table>
  </div>
  <p class="hint">Copy the whole page; everything outside this table is
    ignored. One assignment's own page, or the gradebook, will not do.</p>`;
}

/* a new policy is a new sheet, so the last import's summary is not about it */
function gsImportReset() {
  const el = $('gs-result');
  if (el) el.innerHTML = '';
}

/* clipboard html first: it says where each row starts, which plain text
 * leaves to guesswork, and it carries the due dates */
function onGsPaste(e) {
  e.preventDefault();
  const data = e.clipboardData;
  if (!data) return;
  importGradescopePage(data.getData('text/html'), data.getData('text/plain'));
}

/* Writes what the page says into the sheet and says what it did.  A paste
 * that filled something in moves a sheet on to its results; one that
 * filled nothing stays on the box, saying why.
 *
 * Args:
 *   html (string): the page as html, '' when there is none
 *   text (string): the page as plain text, read when the html has no rows
 */
function importGradescopePage(html, text) {
  if (!state.api || !state.solo || !state.yaml) return;
  const res = toJs(state.api.import_gradescope(state.yaml, html || '',
                                               text || ''));
  const n = res.ok ? Object.keys(res.score_dict).length : 0;
  if (n) {
    for (const [name, score] of Object.entries(res.score_dict)) {
      state.whatIf[name] = score;
      if (res.day_dict[name]) state.whatIfDay[name] = res.day_dict[name];
      else delete state.whatIfDay[name];
    }
    state.gsLast = {
      n, n_policy: res.n_policy, zeroed: res.zeroed || [],
      blank: res.blank || [], missing: res.missing || [],
      unmatched_page: res.unmatched_page || [],
      merged: Object.entries(res.merged || {})
        .map(([src, target]) => `${src} into ${target}`),
    };
    state.step = 'results';
    state.gsOpen = false;
    state.gsDetail = false;
    // a fresh paste is read from its summary lines: every fold shut
    for (const key of Object.keys(state.fold)) {
      if (key.startsWith('cat:')) delete state.fold[key];
    }
    gsImportReset();
    refresh();
    return;
  }
  const el = $('gs-result');
  if (el) {
    el.innerHTML = res.ok
      ? '<p class="msg error">Nothing on that page matched an assignment '
        + 'in this course. Was it the course page on Gradescope?</p>'
      : `<p class="msg error">${escapeHtml(res.error)}</p>`;
  }
}

/* what the last paste did, beyond the count: one fold per list */
function gsListHtml(g) {
  const list = (items, said) => (items && items.length
    ? `<details class="gs-list"><summary>${escapeHtml(said)} <span
        class="sub">${items.length}</span></summary><p>${
      items.map(escapeHtml).join(', ')}</p></details>` : '');

  return list(g.zeroed, 'zeroed (no submission, past due)')
    + list(g.blank, 'on your page with no score yet')
    + list(g.merged, "other versions, filled into their question's box")
    + list(g.missing, 'not on your page')
    + list(g.unmatched_page, 'on your page, not in this policy');
}

/* a saved copy of the page, dropped like any other file */
function importGradescopeFile(name, text) {
  if (!state.solo || !state.yaml) {
    return showPickError(`${name} looks like a saved Gradescope page, which `
      + "fills in a student's own score sheet: open your instructor's "
      + 'student link first, then drop it there.');
  }
  importGradescopePage(text, '');
  const el = $('gs-import');
  if (el) el.scrollIntoView({ block: 'nearest' });
  return true;
}

function isHtmlName(name) {
  return /\.html?$/i.test(name);
}

/* ------------------------------------------------------------------ utils */

function toJs(proxy) {
  const out = proxy.toJs({ dict_converter: Object.fromEntries });
  proxy.destroy();
  return out;
}

function download(text, name, type) {
  saveBlob(new Blob([text], { type }), name);
}

/* a workbook is bytes, which is the one thing that does not cross out of
 * python cleanly, so it arrives base64 encoded */
function downloadBytes(b64, name, type) {
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  saveBlob(new Blob([buf], { type }), name);
}

/* The anchor goes into the document and the url is released later on
 * purpose.  A detached anchor is ignored by some browsers, and revoking the
 * url in the same tick as the click can beat the download to the blob --
 * which saves a file named for the url with no extension and nothing in it. */
function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 30000);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function fmtNum(x) {
  return Number.isInteger(x) ? String(x) : String(Math.round(x * 100) / 100);
}

function pct(x) {
  return x === null || x === undefined ? '–' : `${(x * 100).toFixed(1)}%`;
}

/* ----------------------------------------------------------------- wiring */

$('browse').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', (e) => {
  if (e.target.files.length) takeFileList(e.target.files);
  e.target.value = '';
});

const drop = $('drop');
['dragenter', 'dragover'].forEach((ev) =>
  drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.add('over');
  }));
['dragleave', 'drop'].forEach((ev) =>
  drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.remove('over');
  }));
drop.addEventListener('drop', (e) => {
  takeFileList(e.dataTransfer.files);
});

/* With the drop box folded away, the whole page is the target -- and a file
 * let go of anywhere else would have the browser navigate off to show it.
 * The two boxes handle their own. */
let dragTimer = null;
document.addEventListener('dragover', (e) => {
  if (!isFileDrag(e) || e.target.closest('#drop, #canvas-drop')) return;
  e.preventDefault();
  document.body.classList.add('drag-page');
  // dragleave fires on every child crossed, so the mark lapses instead
  clearTimeout(dragTimer);
  dragTimer = setTimeout(
    () => document.body.classList.remove('drag-page'), 200);
});
document.addEventListener('drop', (e) => {
  document.body.classList.remove('drag-page');
  if (!isFileDrag(e) || e.target.closest('#drop, #canvas-drop')) return;
  e.preventDefault();
  takeFileList(e.dataTransfer.files);
});

function isFileDrag(e) {
  return !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
}

/* the same hundred students, exported by each platform.  the pair is worth
 * having on the page: what canvas leaves out (submission times, and so every
 * late penalty) is easier to see than to explain */
function useExample(name) {
  return afterReady('the example', async () => {
    const res = await fetch(name);
    useCsv(name, await res.text());
  });
}

$('demo').addEventListener('click', () => useExample('ex_gradescope.csv'));
$('demo-canvas').addEventListener('click', () => useExample('ex_canvas.csv'));

$('quick').addEventListener('click', (e) => {
  const cat = e.target.getAttribute('data-cat');
  if (cat === null) return;
  const name = cat || (prompt('Category name — it matches any assignment ' +
    'whose name contains it:') || '').trim().replace(/\s+/g, '').toLowerCase();
  if (name) applyEdit('add_category', { cat: name });
});

/* number inputs commit on change (blur or enter), not on every keystroke:
 * redrawing mid-keystroke would take the caret with it */
$('cats').addEventListener('change', (e) => {
  const act = e.target.getAttribute('data-act');
  if (!act) return;
  const cat = e.target.closest('.cat-card').getAttribute('data-cat');
  const num = Number(e.target.value);

  if (act === 'weight') applyEdit('set_weight', { cat, weight: num });
  else if (act === 'rule' || act === 'rule-n') {
    // the select and the number are one setting: read both, whichever moved
    const card = e.target.closest('.cat-card');
    const rule = card.querySelector('[data-act="rule"]').value;
    const box = card.querySelector('[data-act="rule-n"]');
    // picking a rule where there was none has no number yet, and writing the
    // 0 is what makes the choice stick and the warning appear
    if (!rule) applyEdit('clear_rule', { cat });
    else applyEdit(rule === 'keep' ? 'set_keep_high' : 'set_drop_low',
                   { cat, n: box ? Number(box.value) : 0 });
  } else if (act === 'late-on') {
    applyEdit('set_late', e.target.checked
      ? { cat, late_dict: { penalty_per_day: 0.1, excuse_day: 0 } }
      : { cat, late_dict: null });
  } else if (act === 'late-per') {
    applyEdit('set_late', { cat, late_dict: { penalty_per_day: num / 100 } });
  } else if (act === 'late-excuse') {
    applyEdit('set_late', { cat, late_dict: { excuse_day: num } });
  } else if (act === 'late-grace') {
    applyEdit('set_late', { cat, late_dict: { grace_period_minutes: num } });
  }
});

$('cats').addEventListener('click', (e) => {
  if (e.target.getAttribute('data-act') !== 'remove') return;
  const cat = e.target.closest('.cat-card').getAttribute('data-cat');
  // put back by hand, it is the instructor's category, not the guess
  if (state.seedCat) delete state.seedCat[cat];
  applyEdit('remove_category', { cat });
});

$('thresh-list').addEventListener('change', () =>
  applyEdit('set_grade_thresh', { thresh_list: threshFromForm() }));

$('thresh-list').addEventListener('click', (e) => {
  const i = e.target.getAttribute('data-thresh-drop');
  if (i === null) return;
  const list = threshFromForm();
  list.splice(Number(i), 1);
  applyEdit('set_grade_thresh', { thresh_list: list });
});

$('thresh-add').addEventListener('click', () => {
  const list = threshFromForm();
  const low = list.length ? Math.min(...list.map((t) => t.perc)) : 1;
  list.push({ perc: Math.max(0, low - 0.05), letter: 'new' });
  applyEdit('set_grade_thresh', { thresh_list: list });
});

$('thresh-reset').addEventListener('click', () =>
  applyEdit('set_grade_thresh', { thresh_list: [] }));

/* The weights table: sorting, excluding, un-planning, and dragging one
 * assignment onto another.  Class-wide, where the student card's identical
 * gestures are for one person. */

$('weight-table').addEventListener('change', (e) => {
  const extra = e.target.getAttribute('data-extra');
  if (extra !== null) toggleExtra(extra);
});

$('weight-table').addEventListener('click', (e) => {
  if (e.target.getAttribute('data-extra') !== null) return;

  const sort = e.target.closest('[data-sort]');
  if (sort) {
    const key = sort.getAttribute('data-sort');
    state.sort = (state.sort && state.sort.key === key)
      ? (state.sort.dir === 'up' ? { key, dir: 'down' } : null)
      : { key, dir: 'up' };
    return drawWeightTable();
  }

  const unplan = e.target.getAttribute('data-unplan');
  if (unplan !== null) {
    return applyEdit('set_planned', { ass: unplan, points: 0 });
  }

  const unversion = e.target.getAttribute('data-unversion');
  if (unversion !== null) {
    return applyEdit('remove_versions', { label: unversion });
  }

  const unsub = e.target.getAttribute('data-unsub');
  if (unsub !== null) {
    applyEdit('unmerge', { target: unsub });
    const chip = assChipEl(unsub);
    return chip && chip.focus();
  }

  const add = e.target.getAttribute('data-excl-add');
  if (add !== null) {
    return applyEdit('set_exclude', {
      ass_list: [...state.form.exclude_list, ...add.split(',')],
    });
  }

  if (e.target.id === 'plan-go') return addPlanned();

  if (assDragMoved) return;
  const chip = e.target.closest('[data-ass]');
  if (chip) toggleAssMenu(chip);
});

$('weight-table').addEventListener('keydown', (e) => {
  if (e.key === 'Enter'
      && (e.target.id === 'plan-name' || e.target.id === 'plan-points')) {
    e.preventDefault();
    return addPlanned();
  }
  const chip = e.target.closest('[data-ass]');
  if (!chip) return;
  if (e.key === 'Enter' || e.key === 'ArrowDown') {
    e.preventDefault();
    openAssMenu(chip);
  } else if (e.key === ' ') {
    // opened on the keyup instead: a space released over the menu's first
    // item would press it
    e.preventDefault();
  }
});

$('weight-table').addEventListener('keyup', (e) => {
  const chip = e.target.closest('[data-ass]');
  if (chip && e.key === ' ') openAssMenu(chip);
});

function addPlanned() {
  const name = $('plan-name').value.trim().replace(/\s+/g, '').toLowerCase();
  const points = Number($('plan-points').value) || 0;
  if (!name || points <= 0) return;
  applyEdit('set_planned', { ass: name, points });
}

/* An assignment is excluded by name, and the name is what the chip says, so
 * removing it again is removing that name rather than anything cleverer. */
function toggleExclude(ass) {
  applyEdit('set_exclude', {
    ass_list: without((state.form || {}).exclude_list, ass),
  });
}

function toggleExtra(ass) {
  applyEdit('set_extra', {
    ass_list: without((state.form || {}).extra_list, ass),
  });
}

/* An assignment is named by the chip, and the name in the policy may be a
 * fragment of it, so switching a setting off removes whatever named it
 * rather than looking for the full name and finding nothing. */
function without(cur, ass) {
  const list = cur || [];
  const hit = list.filter((s) => ass.includes(s));
  return hit.length ? list.filter((s) => !hit.includes(s)) : [...list, ass];
}

/* the same pointer drag as the student card, on the class-wide table */
let assDrag = null;
let assDragMoved = false;

$('weight-table').addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const chip = e.target.closest('[data-ass]');
  if (!chip) return;

  assDrag = { from: chip.getAttribute('data-ass'), chip,
              x: e.clientX, y: e.clientY, moved: false };
  try {
    chip.setPointerCapture(e.pointerId);
  } catch (err) { /* an optimisation only */ }
});

$('weight-table').addEventListener('pointermove', (e) => {
  if (!assDrag) return;

  if (!assDrag.moved) {
    if (Math.hypot(e.clientX - assDrag.x, e.clientY - assDrag.y) < 5) return;
    assDrag.moved = true;
    assDrag.chip.classList.add('dragging');
    const ghost = document.createElement('div');
    ghost.id = 'drag-ghost';
    document.body.appendChild(ghost);
  }

  markDrag(assDropAt(e.clientX, e.clientY), assDrag.from, e.clientX,
           e.clientY);
});

/* An assignment left out for everyone has no grade to raise, so it is no
 * place to drop another. */
function assDropAt(x, y) {
  const over = chipAtSel(x, y, '#weight-table [data-ass]');
  return over && !over.classList.contains('is-off') ? over : null;
}

$('weight-table').addEventListener('pointerup', (e) => {
  if (!assDrag) return;

  const from = assDrag.from;
  const moved = assDrag.moved;
  const over = moved ? assDropAt(e.clientX, e.clientY) : null;
  assDrag = null;
  clearDragMarks();

  if (!moved) return;
  assDragMoved = true;
  setTimeout(() => { assDragMoved = false; }, 0);

  const to = over && over.getAttribute('data-ass');
  if (!to || to === from) return;
  mergeInto(to, from);
});

/* to = max(to, from) for the whole class, with from left out so it stops
 * counting a second time under its own weight: one edit, so one undo.  The
 * python side (edit.merge) writes both lines. */
function mergeInto(to, from) {
  applyEdit('merge', { target: to, source: from });
}

/* ------------------------------------------------ the assignment menu */

/* One menu, open on at most one assignment, drawn outside the table so the
 * table can redraw under it.  It holds every class-wide decision about that
 * assignment; a student's own waivers stay on the student card. */
function toggleAssMenu(chip) {
  const menu = $('ass-menu');
  if (menu && menu.dataset.ass === chip.getAttribute('data-ass')) {
    return closeAssMenu(true);
  }
  openAssMenu(chip);
}

function openAssMenu(chip, page) {
  closeAssMenu();
  const ass = chip.getAttribute('data-ass');

  const menu = document.createElement('div');
  menu.id = 'ass-menu';
  menu.className = 'ass-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', `${ass}, for everyone`);
  menu.dataset.ass = ass;
  menu.innerHTML = page === 'merge' ? assMergeHtml(ass) : assMenuHtml(ass);
  document.body.appendChild(menu);

  const box = chip.getBoundingClientRect();
  const left = Math.min(box.left, window.innerWidth - menu.offsetWidth - 8);
  menu.style.left = `${Math.max(4, left) + window.scrollX}px`;
  menu.style.top = `${box.bottom + 4 + window.scrollY}px`;

  chip.setAttribute('aria-expanded', 'true');
  const first = menu.querySelector('[role^="menuitem"]');
  if (first) first.focus();
}

/* focus goes back to the chip only when the menu had it: a click elsewhere
 * on the page keeps what it clicked */
function closeAssMenu(refocus) {
  const menu = $('ass-menu');
  if (!menu) return;
  const ass = menu.dataset.ass;
  menu.remove();

  const chip = assChipEl(ass);
  if (!chip) return;
  chip.setAttribute('aria-expanded', 'false');
  if (refocus) chip.focus();
}

function assChipEl(ass) {
  return $('weight-table').querySelector(
    `[data-ass="${CSS.escape(ass)}"]`);
}

function assMenuHtml(ass) {
  const form = state.form || {};
  const excl = (form.exclude_list || []).filter((x) => ass.includes(x));
  const why = (((state.report || {}).excluded_list || [])
    .find((a) => a.name === ass) || {}).excluded_by;
  const sub = maxOf(ass);
  const planned = ((state.grades || {}).row_list || [])
    .some((r) => r.assignment === ass && r.planned);
  const extra = isExtra(ass);
  const item = (act, label, role = 'menuitem') =>
    `<button type="button" role="${role}" data-act="${act}"${
      role === 'menuitemcheckbox' ? ` aria-checked="${extra}"` : ''}>${
      escapeHtml(label)}</button>`;

  const row = [];
  const group = groupOf(ass);
  const ver = (((state.grades || {}).row_list || [])
    .find((r) => r.assignment === ass) || {}).versions || [];
  if (group) {
    row.push(`<p class="menu-note">${ver.length
      ? `the best of its ${ver.length} ${plural(ver.length, 'version')}: ${
        escapeHtml(ver.join(', '))}`
      : `its versions, ${escapeHtml(group.pattern_list.join(', '))}, are `
        + 'not uploaded yet'}</p>`);
  }
  if (excl.length) {
    row.push(item('count', 'count it again'));
    if (excl.some((x) => x !== ass)) {
      row.push(`<p class="menu-note">also counts ${
        escapeHtml(excl.join(', '))} again: assignments/exclude matches
        by fragment</p>`);
    }
  } else if (why) {
    // left out by the completion threshold or its point value, which no
    // switch on this row can undo
    row.push(`<p class="menu-note">${escapeHtml(why)}</p>`);
  } else {
    row.push(item('leave-out', 'leave out for everyone'));
    row.push(item('merge-page', `take the better of ${ass} and…`));
    if (sub) {
      row.push(item('unmerge', `count ${sub.join(', ')} on its own again`));
    }
  }
  if (group) row.push(item('unversion', 'count its versions separately'));
  else if (!excl.length && !why) row.push(item('group', 'group versions…'));
  row.push(item('extra', 'extra credit', 'menuitemcheckbox'));
  if (planned) row.push(item('unplan', 'remove this planned assignment'));
  return row.join('');
}

/* The second page: every other assignment, by name.  A list of buttons
 * rather than a select, because a closed select changes on an arrow key and
 * a merge is not something to make while scrolling past it. */
function assMergeHtml(ass) {
  const cur = maxOf(ass) || [];
  const res = state.grades || {};
  const name = [...(res.row_list || []).map((r) => r.assignment),
                ...((state.report || {}).excluded_list || [])
                  .map((a) => a.name)]
    .filter((a) => a !== ass && !cur.includes(a))
    .sort((a, b) => a.localeCompare(b));

  return `<p class="menu-note">${escapeHtml(ass)} takes each student's
      better score; the other is left out</p>` +
    name.map((a) => `<button type="button" role="menuitem"
      data-act="merge" data-src="${escapeHtml(a)}">${escapeHtml(a)}</button>`)
      .join('') +
    `<button type="button" role="menuitem" data-act="back"
      class="menu-back">back</button>`;
}

/* ------------------------------------------- grouping versions by pattern */

/* Versions of one question, each its own gradescope assignment, graded as
 * one: the label is the assignment from then on.  The form shows what the
 * pattern matches, and anything grading would refuse, before it is written;
 * the matching is python's (web.preview_versions), so what is previewed is
 * what grading does. */
function openGroupForm(ass) {
  $('group-form').hidden = false;
  $('group-open').setAttribute('aria-expanded', 'true');
  if (ass) {
    const guess = guessGroup(ass);
    $('group-label').value = guess.label;
    $('group-pattern').value = guess.pattern;
  }
  previewGroup();
  $(ass ? 'group-pattern' : 'group-label').focus();
}

function closeGroupForm() {
  $('group-form').hidden = true;
  $('group-open').setAttribute('aria-expanded', 'false');
  $('group-open').focus();
}

/* A starting point from one version's name: the letter after the quiz
 * number is the version, so quiz1a_q1_bayes_bark_01 offers quiz1_q1 and
 * quiz1?_q1_*, and exam2a offers exam2 and exam2?.  Anything else starts
 * from the name itself. */
function guessGroup(ass) {
  const m = /^([a-z]+\d+)[a-z](_[a-z]+\d+)?(_.*)?$/.exec(ass);
  if (!m) return { label: ass, pattern: ass };
  return { label: m[1] + (m[2] || ''),
           pattern: `${m[1]}?${m[2] || ''}${m[3] ? '_*' : ''}` };
}

let groupTimer = null;

function previewGroup() {
  clearTimeout(groupTimer);
  const label = normName($('group-label').value);
  const pattern = $('group-pattern').value.trim();
  const out = $('group-preview');
  $('group-apply').disabled = true;
  if (!label || !pattern || !state.csv) {
    out.innerHTML = '<p class="hint">type a label and a pattern to see ' +
      'which assignments it takes in</p>';
    return;
  }

  const res = toJs(state.api.preview_versions(state.csv, state.yaml, label,
                                              pattern, state.name));
  const n = res.member_list.length;
  out.innerHTML = (n
    ? `<p class="group-hit">takes in ${n} ${plural(n, 'assignment')}: ` +
      `<span class="mono">${escapeHtml(res.member_list.join(', '))}</span>` +
      '</p>'
    : '<p class="group-hit">matches no assignment</p>') +
    msgList(res.error ? [res.error] : [], 'error') +
    msgList(res.warn_list, 'warn');
  $('group-apply').disabled = !res.ok;
}

$('group-open').addEventListener('click', () => {
  if ($('group-form').hidden) openGroupForm();
  else closeGroupForm();
});
$('group-cancel').addEventListener('click', closeGroupForm);
$('group-form').addEventListener('input', () => {
  clearTimeout(groupTimer);
  groupTimer = setTimeout(previewGroup, 150);
});
$('group-form').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeGroupForm();
  }
});
$('group-form').addEventListener('submit', (e) => {
  e.preventDefault();
  previewGroup();
  if ($('group-apply').disabled) return;
  const label = normName($('group-label').value);
  applyEdit('set_versions',
            { label, pattern: $('group-pattern').value.trim() });
  $('group-form').hidden = true;
  $('group-open').setAttribute('aria-expanded', 'false');
  const chip = assChipEl(label);
  (chip || $('group-open')).focus();
});

document.addEventListener('click', (e) => {
  const menu = $('ass-menu');
  if (!menu) return;

  const btn = e.target.closest('#ass-menu [data-act]');
  if (!btn) {
    if (!menu.contains(e.target) && !e.target.closest('[data-ass]')) {
      closeAssMenu();
    }
    return;
  }

  const ass = menu.dataset.ass;
  const act = btn.getAttribute('data-act');
  if (act === 'merge-page' || act === 'back') {
    return openAssMenu(assChipEl(ass), act === 'back' ? null : 'merge');
  }

  closeAssMenu();
  if (act === 'leave-out' || act === 'count') toggleExclude(ass);
  else if (act === 'merge') mergeInto(ass, btn.getAttribute('data-src'));
  else if (act === 'unmerge') applyEdit('unmerge', { target: ass });
  else if (act === 'group') return openGroupForm(ass);
  else if (act === 'unversion') {
    applyEdit('remove_versions', { label: groupOf(ass).label });
  }
  else if (act === 'extra') toggleExtra(ass);
  else if (act === 'unplan') applyEdit('set_planned', { ass, points: 0 });

  const chip = assChipEl(ass);
  if (chip) chip.focus();
});

document.addEventListener('keydown', (e) => {
  const menu = $('ass-menu');
  if (!menu || !menu.contains(e.target)) return;

  if (e.key === 'Escape') {
    e.preventDefault();
    return closeAssMenu(true);
  }
  if (e.key === 'Tab') return closeAssMenu(true);

  const item = [...menu.querySelectorAll('[role^="menuitem"]')];
  const at = item.indexOf(document.activeElement);
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (step) {
    e.preventDefault();
    item[(at + step + item.length) % item.length].focus();
  } else if (e.key === 'Home' || e.key === 'End') {
    e.preventDefault();
    item[e.key === 'Home' ? 0 : item.length - 1].focus();
  }
});

$('weight-table').addEventListener('pointercancel', () => {
  assDrag = null;
  clearDragMarks();
});

$('stud').addEventListener('input', () => drawStudent(state.form));
$('stud-clear').addEventListener('click', () => {
  $('stud').value = '';
  drawStudent(state.form);
});

$('gs-import').addEventListener('paste', (e) => {
  if (e.target.id === 'gs-paste') onGsPaste(e);
});
// the box is only a place to paste: anything typed or dropped into it is
// not a page
$('gs-import').addEventListener('input', (e) => {
  if (e.target.id === 'gs-paste') e.target.value = '';
});

$('stud-card').addEventListener('change', (e) => {
  const stud = pickedStudent();

  // a score a student has entered.  it goes nowhere near the policy: the
  // file says what counts, and this says what they got
  const what = e.target.getAttribute('data-whatif');
  if (what !== null) {
    const text = e.target.value.trim();
    if (text === '') delete state.whatIf[what];
    else state.whatIf[what] = Number(text);
    refresh();
    return keepFocus(what);
  }

  // how late one of them was.  a separate answer from the score, because
  // when it was handed in is not something the score says
  const day = e.target.getAttribute('data-whatif-day');
  if (day !== null) {
    const text = e.target.value.trim();
    if (text === '' || Number(text) === 0) delete state.whatIfDay[day];
    else state.whatIfDay[day] = Math.max(0, Math.round(Number(text)));
    refresh();
    return keepFocus(day, 'data-whatif-day');
  }

  if (e.target.id === 'stud-note') {
    if (!stud) return;
    return applyEdit('set_note',
                     { email: stud.email, note: e.target.value });
  }

  // a student adding what they were told applies to them.  the same edit
  // an instructor would make, in the same section, because it is the same
  // file -- theirs is just the copy that was posted for the class
  const adjust = e.target.getAttribute('data-adjust');
  if (stud && adjust !== null) {
    const ass = e.target.value;
    if (!ass) return;
    return addAdjust(stud, adjust, ass);
  }

  const cat = e.target.getAttribute('data-excuse');
  if (stud && cat !== null) {
    applyEdit('set_excuse_offset',
              { cat, email: stud.email, days: Number(e.target.value) });
  }
});

/* One assignment into one of the two waive sections, keeping whatever is
 * already there.  set_waive replaces the list, so it is read first. */
function addAdjust(stud, field, ass) {
  const set = new Set(waiveList(state.form, field));
  set.add(ass);
  applyEdit('set_waive',
            { email: stud.email, ass_list: [...set], field });
}

/* Clicking a score box selects what is in it, so that typing replaces the
 * score rather than appending to it.  The gesture is "what if this were
 * something else", and the something else is almost never the old number
 * with a digit stuck on the front of it. */
$('stud-card').addEventListener('focusin', (e) => {
  if (e.target.matches
      && e.target.matches('[data-whatif], [data-whatif-day]')) {
    e.target.select();
  }
});

/* A redraw builds the card again from scratch, which throws away the element
 * the keyboard was about to move to -- so tab out of a score and focus lands
 * on the document, where the next tab starts again from the top of the page.
 * Filling in a term's worth of suppositions is the whole gesture here, so it
 * has to survive doing it twice.
 *
 * Only when focus fell to nothing: if something that still exists has taken
 * it, that was deliberate and taking it back would be worse. */
function keepFocus(name, attr = 'data-whatif') {
  if (document.activeElement && document.activeElement !== document.body) {
    return;
  }
  const box = $('stud-card').querySelector(
    `[${attr}="${CSS.escape(name)}"]`);
  if (box) box.focus();
}

/* Dragging a score onto another, on pointer events rather than html5 drag
 * and drop.  That api refuses to begin a drag for reasons the page cannot
 * see -- a child that isn't draggable, a browser that won't drag a form
 * control, a text selection starting instead -- and when it declines, no
 * event fires at all.  Pointer events always fire, so this either works or
 * leaves a trace of where it stopped.
 */
let drag = null;
let suppressClick = false;

function chipAt(x, y) {
  return chipAtSel(x, y, '#stud-card [data-score]');
}

function chipAtSel(x, y, sel) {
  const el = document.elementFromPoint(x, y);
  return el ? el.closest(sel) : null;
}

/* The label under the cursor says what the drop would do, not merely what is
 * being dragged: over nothing it is the assignment, over a target it is the
 * whole operation, so the result is readable before it is committed. */
function markDrag(over, from, x, y) {
  const ghost = $('drag-ghost');
  if (ghost) {
    // kept inside the window: a label hanging off the right edge gives the
    // page a horizontal scrollbar, which narrows the table underneath it
    // and moves the very column the drop is aimed at
    const wide = ghost.offsetWidth || 0;
    ghost.style.left = `${Math.max(
      2, Math.min(x + 14, window.innerWidth - wide - 8))}px`;
    ghost.style.top = `${y + 14}px`;
  }

  document.querySelectorAll('.drop-target').forEach(
    (el) => el.classList.remove('drop-target'));

  // a score belongs to the student on screen, an assignment to the class
  const score = over && over.getAttribute('data-score');
  const to = score || (over && over.getAttribute('data-ass'));

  if (to && to !== from) {
    over.classList.add('drop-target');
    if (ghost) ghost.textContent = maxLabel(to, from, Boolean(score));
    if (ghost) ghost.classList.add('is-over');
  } else if (ghost) {
    ghost.textContent = from;
    ghost.classList.remove('is-over');
  }
}

/* A drop onto a target that already takes a maximum adds to that operation
 * rather than replacing it, so the label has to name everything already in
 * it -- otherwise dragging hw0 onto hw2 = max(hw2, hw3) promises something
 * narrower than what it does. */
function maxLabel(to, from, perStudent) {
  const cur = perStudent ? studMaxOf(to) : (maxOf(to) || []);
  const label = `${to} = max(${[...new Set([to, ...cur, from])].join(', ')})`;
  return perStudent ? label : `${label}, ${from} left out`;
}

function studMaxOf(ass) {
  const stud = pickedStudent();
  if (!stud) return [];

  const cur = ((state.form || {}).max_list || [])
    .find((s) => s.email === stud.email);
  return ((cur || {}).target_dict || {})[ass] || [];
}

function clearDragMarks() {
  document.querySelectorAll('.dragging, .drop-target').forEach(
    (el) => el.classList.remove('dragging', 'drop-target'));
  const ghost = $('drag-ghost');
  if (ghost) ghost.remove();
}

$('stud-card').addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const chip = e.target.closest('[data-score]');
  if (!chip) return;

  // The middle of a student's chip is the box its score is typed into, which
  // is also where anybody dragging it will take hold.  So a press there is
  // both things at once, and which one it was is not known until the pointer
  // either moves or doesn't: the box keeps the press, and the drag stays a
  // candidate until the slop is passed.
  const inBox = !!e.target.closest('input');

  drag = { from: chip.getAttribute('data-score'), chip,
           x: e.clientX, y: e.clientY, moved: false, inBox };

  // capture, so a pointer that outruns the chip still reports back to it.
  // it is an optimisation, not a requirement -- the drop is worked out from
  // the coordinates -- so a browser that refuses must not stop the drag.
  // not taken over a box, where it would cost the caret the press was for
  if (inBox) return;
  try {
    chip.setPointerCapture(e.pointerId);
  } catch (err) { /* carry on without it */ }
});

$('stud-card').addEventListener('pointermove', (e) => {
  if (!drag) return;

  if (!drag.moved) {
    // a few pixels of slop, so a click with a shaky hand stays a click
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
    drag.moved = true;

    // it was a drag after all: hand the press back from the score box, or
    // the gesture drags a selection of digits around instead of a chip
    if (drag.inBox) {
      if (document.activeElement) document.activeElement.blur();
      const sel = window.getSelection();
      if (sel) sel.removeAllRanges();
    }

    drag.chip.classList.add('dragging');

    const ghost = document.createElement('div');
    ghost.id = 'drag-ghost';
    ghost.textContent = drag.from;
    document.body.appendChild(ghost);
  }

  markDrag(chipAt(e.clientX, e.clientY), drag.from, e.clientX, e.clientY);
});

$('stud-card').addEventListener('pointerup', (e) => {
  if (!drag) return;

  const from = drag.from;
  const moved = drag.moved;
  const over = moved ? chipAt(e.clientX, e.clientY) : null;
  drag = null;
  clearDragMarks();

  if (!moved) return;

  // a pointerup is followed by a click, and the chip's click waives; a drag
  // is not a waiver
  suppressClick = true;
  setTimeout(() => { suppressClick = false; }, 0);

  if (over && over.getAttribute('data-score') !== from) {
    dropSubstitute(from, over.getAttribute('data-score'));
  }
});

$('stud-card').addEventListener('pointercancel', () => {
  drag = null;
  clearDragMarks();
});

/* one click, one waiver: the chip is the control */
$('stud-card').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  // a student's chip holds a score box: those keys belong to whoever is
  // typing in it, not to the chip around it
  if (e.target.closest('input')) return;
  const chip = e.target.closest('[data-score]');
  if (!chip) return;
  e.preventDefault();
  chip.click();
});

$('stud-card').addEventListener('click', (e) => {
  if (suppressClick) return;
  const stud = pickedStudent();
  if (!stud) return;

  // a makeup that counts as the better of two, said from the adjust form
  if (e.target.id === 'max-add') {
    const to = $('max-to').value;
    const from = $('max-from').value;
    if (to && from && to !== from) dropSubstitute(from, to);
    return;
  }

  // an adjustment the reader is taking back out of their own copy
  const unadjust = e.target.getAttribute('data-unadjust');
  if (unadjust !== null) {
    const ass = e.target.getAttribute('data-ass');
    if (unadjust === 'excuse') {
      return applyEdit('set_excuse_offset',
                       { cat: ass, email: stud.email, days: 0 });
    }
    if (unadjust === 'max') {
      return applyEdit('set_max',
                       { email: stud.email, target: ass, ass_list: [] });
    }
    const set = new Set(waiveList(state.form, unadjust));
    set.delete(ass);
    return applyEdit('set_waive',
                     { email: stud.email, ass_list: [...set],
                       field: unadjust });
  }

  // a click that landed in a score box is somebody about to type, not
  // somebody waiving the assignment they are typing into
  if (e.target.closest('input')) return;

  const undo = e.target.getAttribute('data-unmax');
  if (undo !== null) {
    return applyEdit('set_max',
                     { email: stud.email, target: undo, ass_list: [] });
  }

  const chip = e.target.closest('[data-score], [data-late]');
  if (!chip) return;

  const late = chip.hasAttribute('data-late');
  const ass = chip.getAttribute(late ? 'data-late' : 'data-score');
  const field = late ? 'waive_late' : 'waive';

  const cur = waiveOf(state.form, field).find((w) => w.email === stud.email);
  const set = new Set(cur ? cur.ass_list : []);
  if (set.has(ass)) set.delete(ass); else set.add(ass);

  applyEdit('set_waive',
            { email: stud.email, ass_list: [...set], field });
});

$('waive-list').addEventListener('click', (e) => {
  const goto = e.target.getAttribute('data-goto');
  if (goto !== null) {
    $('stud').value = goto;
    drawStudent(state.form);
    $('stud').scrollIntoView({ block: 'center' });
    return;
  }
  const undo = e.target.getAttribute('data-undo');
  if (undo !== null) undoAdjustment(undo);
});

$('email-save').addEventListener('click', () =>
  applyEdit('set_email_list', {
    email_list: $('email-list').value.split(/[\n,]/)
      .map((s) => s.trim()).filter(Boolean),
  }));

$('email-clear').addEventListener('click', () => {
  $('email-list').value = '';
  applyEdit('set_email_list', { email_list: [] });
});

$('stud-card').addEventListener('click', (e) => {
  if (e.target.id === 'stud-csv') downloadStudentCsv();
});

$('files').addEventListener('click', (e) => {
  const el = e.target.closest('[data-file]');
  if (!el) return;
  const key = el.getAttribute('data-file');
  e.preventDefault();

  const part = fileOf(key);
  if (!part) return;
  download(part[0], part[1], part[2]);

  // the text that went out, not whatever the document says by the time this
  // is read: those are the same right now, and an edit mid-download would
  // make marking the live document a lie
  if (key === 'yaml') markSaved(part[0]);
  if (key === 'csv') state.savedCsv = part[0];
  drawFiles();
});

$('undo').addEventListener('click', undo);
$('redo').addEventListener('click', redo);
$('savebar-load').addEventListener('click', () => $('file').click());
$('head-toggle').addEventListener('click', () => {
  state.headOpen = !state.headOpen;
  drawHead();
});

/* Ctrl+Z and Ctrl+Shift+Z (or Ctrl+Y) step through policy versions --
 * except in a box being typed in, where they belong to the text. */
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const key = e.key.toLowerCase();
  if (key !== 'z' && key !== 'y') return;
  if (isTyping(document.activeElement) || !state.csv) return;

  e.preventDefault();
  if (key === 'y' || e.shiftKey) redo();
  else undo();
});

function isTyping(el) {
  if (!el) return false;
  if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
  if (el.tagName === 'SELECT') return true;
  return el.tagName === 'INPUT'
    && !['checkbox', 'radio', 'button', 'submit'].includes(el.type);
}

$('messages').addEventListener('click', (e) => {
  const from = e.target.getAttribute('data-makeup');
  if (from === null) return;
  const to = e.target.getAttribute('data-makeup-to');
  // the same one step as dragging it onto its partner: the makeup counts
  // through the partner and stops counting under its own weight
  mergeInto(to, from);
});

$('messages').addEventListener('click', (e) => {
  if (e.target.id !== 'reseed') return;
  seedPolicy();
  refresh();
});

/* the export box takes one kind of file and means one thing by it, so a csv
 * dropped here is always the template, never a new gradebook to grade */
const canvasDrop = $('canvas-drop');
['dragenter', 'dragover'].forEach((ev) =>
  canvasDrop.addEventListener(ev, (e) => {
    e.preventDefault();
    canvasDrop.classList.add('over');
  }));
['dragleave', 'drop'].forEach((ev) =>
  canvasDrop.addEventListener(ev, (e) => {
    e.preventDefault();
    canvasDrop.classList.remove('over');
  }));
canvasDrop.addEventListener('drop', (e) => {
  const file = e.dataTransfer.files[0];
  if (file) takeCanvasFile(file);
});
canvasDrop.addEventListener('click', (e) => {
  if (e.target.id === 'canvas-browse') $('canvas-file').click();
});
$('canvas-file').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (file) takeCanvasFile(file);
  e.target.value = '';
});

/* the panes are in the page rather than rendered into it, so each of these
 * is wired once -- and a CRN typed into one survives every redraw */
$('export-mode').addEventListener('click', (e) => {
  const mode = e.target.dataset && e.target.dataset.mode;
  if (mode) setExportMode(mode);
});

$('dl-grades').addEventListener('click', () =>
  download(state.grades.csv, 'grade_full.csv', 'text/csv'));

$('dl-canvas').addEventListener('click', () => {
  const res = toJs(state.api.canvas_export(
    state.csv, state.yaml, state.canvasText, state.name, true));
  if (!res.ok) return ($('canvas-hint').textContent = res.error);
  download(res.csv, stamped('canvas_upload', 'csv'), 'text/csv');
});

$('banner-go').addEventListener('click', runBanner);
$('export-pane-banner').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runBanner();
});

$('view').addEventListener('change', (e) => {
  state.view = e.target.value;
  drawInspector();
});

$('mode').addEventListener('click', (e) => {
  const mode = e.target.getAttribute('data-mode');
  if (!mode || e.target.disabled) return;
  state.mode = mode;
  drawInspector();
});

/* This tab is the only place the policy exists until it is downloaded, and a
 * closed tab takes it with it -- an afternoon of weights and waivers, gone to
 * a stray ctrl-w.  Only unsaved editing is worth stopping anybody over: a
 * saved document is not at risk, and a seed nobody has touched is not work.
 *
 * The browser picks the wording; nothing said here is shown. */
window.addEventListener('beforeunload', (e) => {
  // a student's typing is at risk only where the browser keeps nothing
  if (state.solo) {
    if (state.stored || !(Object.keys(state.whatIf).length
        || Object.keys(state.whatIfDay).length)) return;
  } else if (!state.csv || !isDirty()) return;
  e.preventDefault();
  // older browsers want the property set, and one of the two always lands
  e.returnValue = '';
});

/* the student link: copying it, the page it opens, and what it keeps */
$('files').addEventListener('click', (e) => {
  if (e.target.id === 'student-link') copyStudentLink(e.target);
});

/* the input step's controls, open or folded into the bar */
$('gs-import').addEventListener('click', (e) => {
  const id = e.target.id;
  if (id === 'store-clear') return clearStudentWork();
  if (id === 'gs-manual') {
    // straight to an empty sheet, every category open to type into
    state.step = 'results';
    for (const c of (state.form || {}).cat_list || []) {
      state.fold[`cat:${c.name}`] = true;
    }
    return refresh();
  }
  if (id === 'gs-again' || id === 'gs-cancel') {
    state.gsOpen = id === 'gs-again';
    drawGsImport();
    if (state.gsOpen) $('gs-paste').focus();
    return;
  }
  if (id === 'gs-details') {
    state.gsDetail = !state.gsDetail;
    drawGsImport();
  }
});

// a second link pasted into the same tab changes only the hash, which
// reloads nothing by itself
window.addEventListener('hashchange', () => {
  if (studentLinkCode() !== null) location.reload();
});

markStudentLink();
boot();
