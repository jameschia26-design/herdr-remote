"""A TUI rule row is one terminal row, and a phone must not fold it into three.

Pi's editor frame is drawn as ONE row of U+2500 repeated to the pty's column count, and the web
client never resizes the pty (there is no `resize`/`cols` anywhere in web/js), so that row is wider
than a 390px viewport by construction. `.term-content` wraps on purpose -- `pre-wrap` plus
`overflow-wrap: anywhere`, which is what makes a wide pane readable on a phone -- and the same row
then soft-wrapped two or three high, so one editor frame read as six stacked purple rules.

The fix keys off the ROW'S OWN TEXT (a rule is box-drawing glyphs and spaces and nothing else), not
off device type and not off a media query, so it is measured at a phone width and at a desktop
width and both have to answer the same way: a rule row is exactly one line-height tall, and ordinary
prose stays as tall as it needs to be.

Skipped, not failed, when playwright or a chromium build is missing.
"""
import os
from pathlib import Path
import unittest


PAGE = (Path(__file__).resolve().parents[1] / "web" / "index.html").as_uri()

CHROME_CANDIDATES = [
    os.environ.get("HERDR_TEST_CHROME", ""),
    os.path.expanduser("~/.cache/ms-playwright/chromium-1223/chrome-linux64/chrome"),
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
]

PHONE = {"width": 390, "height": 844}
DESKTOP = {"width": 1440, "height": 900}

# A border row as a pty of 80+ columns draws it, and prose long enough to fill the widest viewport
# here several times over -- the two rows have to disagree about wrapping at BOTH widths.
RULE = "\u2500" * 200
PROSE = "the long prose line, which has to keep wrapping " * 40


def _chrome():
    for path in CHROME_CANDIDATES:
        if path and os.path.exists(path):
            return path
    return None


try:  # pragma: no cover - environment probe
    from playwright.sync_api import sync_playwright
except ImportError:  # pragma: no cover
    sync_playwright = None


# One browser for the file, for the reason spelled out in test_web_keys.py: `unittest discover` runs
# every test_web_*.py in one process and concurrent chromiums make `page.goto` time out.
_shared = {}


def setUpModule():  # noqa: N802 - unittest's own name
    if sync_playwright is None or _chrome() is None:
        return
    _shared["playwright"] = sync_playwright().start()
    _shared["browser"] = _shared["playwright"].chromium.launch(executable_path=_chrome())


def tearDownModule():  # noqa: N802 - unittest's own name
    if "browser" in _shared:
        _shared["browser"].close()
        _shared["playwright"].stop()
    _shared.clear()


SNAPSHOT = {
    "type": "agents",
    "agents": [{"pane_id": "wB:pH", "agent": "claude", "label": "", "status": "working",
                "cwd": "/work/billing", "project": "billing", "host": "local", "remote": None,
                "workspace_id": "wB", "tab_id": "wB:t1", "title": "", "focused": True,
                "scrollback": 0, "viewport_rows": 40, "has_session": True}],
    "spaces": {"workspaces": [], "tabs": []},
    "panes": [],
}

# Line 0 is the unit of measure (exactly one line-height, whatever the font size at this width),
# line 1 is the rule row under test, line 2 is the prose that must still wrap.
CONTENT = "short\n" + RULE + "\n" + PROSE
# The same buffer with lines 1 and 2 swapped: patching CONTENT to this flips a rule row to prose and
# a prose row to rule IN PLACE, which is the reconcile path the first test cannot reach.
FLIPPED = "short\n" + PROSE + "\n" + RULE


@unittest.skipIf(sync_playwright is None, "playwright is not installed")
@unittest.skipIf(_chrome() is None, "no chromium build available")
class WebTermRuleWrappingTests(unittest.TestCase):
    """Measured boxes, not CSS text: "a rule row does not wrap" is a claim about layout, and the
    class that earns it has to survive the reconciler reusing a line node."""

    @classmethod
    def setUpClass(cls):
        cls.page = _shared["browser"].new_page(viewport=PHONE)
        cls.page.goto(PAGE)
        cls.page.evaluate("""s => {
          activeWorkspace = null; activeTab = null;
          handleMessage(s);
          ws = {readyState: 1, send: () => {}};
          openTerminal('wB:pH');
          clearInterval(refreshInterval);   // it would re-read over the content under test
        }""", SNAPSHOT)

    @classmethod
    def tearDownClass(cls):
        cls.page.close()

    def heights(self):
        return self.page.evaluate("""() => {
          const lines = [...document.getElementById('termContent').children];
          const h = i => lines[i].getBoundingClientRect().height;
          return {line: h(0), rule: h(1), prose: h(2),
                  cls: lines[1].className, count: lines.length};
        }""")

    def flip(self, content):
        """Patch one buffer over another and report lines 1 and 2. `same` has to be true or the
        measurement says nothing: a rebuild reclassifies every row for free, and the claim under
        test is that a REUSED line gets reclassified and re-measured."""
        return self.page.evaluate("""content => {
          const el = document.getElementById('termContent');
          const before = [...el.children].slice(1, 3);
          mirrorPatch(el, content);
          const lines = [...el.children];
          const h = i => lines[i].getBoundingClientRect().height;
          return {same: lines[1] === before[0] && lines[2] === before[1],
                  line: h(0), one: h(1), two: h(2),
                  cls: [lines[1].className, lines[2].className], count: lines.length};
        }""", content)

    def test_a_box_drawing_row_stays_one_row_while_prose_still_wraps(self):
        got = self.page.evaluate("""body => {
          const el = document.getElementById('termContent');
          el.__mirror = null;
          mirrorPatch(el, body);
        }""", CONTENT)
        self.assertIsNone(got)
        for name, viewport in (("390x844", PHONE), ("1440x900", DESKTOP)):
            with self.subTest(viewport=name):
                self.page.set_viewport_size(viewport)
                m = self.heights()
                self.assertEqual(m["count"], 3, f"{name}: the mirror lost a line")
                self.assertIn("term-rule", m["cls"], f"{name}: the rule row was not classified")
                self.assertAlmostEqual(
                    m["rule"], m["line"], delta=0.5,
                    msg=f"{name}: a rule row wrapped ({m['rule']}px against one line of "
                        f"{m['line']}px)")
                self.assertGreater(
                    m["prose"], m["line"] * 1.5,
                    f"{name}: the prose row stopped wrapping ({m['prose']}px against one line of "
                    f"{m['line']}px)")
                self.page.set_viewport_size(PHONE)

    def test_a_flip_between_rule_and_prose_is_measured_on_the_patch_path(self):
        self.page.set_viewport_size(PHONE)
        # Build once, so the next patch is a reconcile rather than a full build.
        self.page.evaluate("""body => {
          const el = document.getElementById('termContent');
          el.__mirror = null;
          mirrorPatch(el, body);
        }""", CONTENT)
        # (patched buffer, line 1 loses term-rule, line 2 gains it) -- the rule->prose direction
        # first, then back, so both are exercised against a live mirror.
        for name, viewport in (("390x844", PHONE), ("1440x900", DESKTOP)):
            with self.subTest(viewport=name, flip="rule->prose"):
                self.page.set_viewport_size(viewport)
                m = self.flip(FLIPPED)
                self.assertEqual(m["count"], 3, f"{name}: the patch lost a line")
                self.assertTrue(m["same"], f"{name}: the lines were rebuilt, not patched")
                self.assertNotIn(
                    "term-rule", m["cls"][0],
                    f"{name}: a rule row turned into prose but kept the class")
                self.assertGreater(
                    m["one"], m["line"] * 1.5,
                    f"{name}: the ex-rule row did not grow into prose ({m['one']}px against one "
                    f"line of {m['line']}px)")
                self.assertIn(
                    "term-rule", m["cls"][1],
                    f"{name}: a prose row turned into a rule but was not classified")
                self.assertAlmostEqual(
                    m["two"], m["line"], delta=0.5,
                    msg=f"{name}: the ex-prose row shrank to {m['two']}px, not the one line of "
                        f"{m['line']}px")
            with self.subTest(viewport=name, flip="prose->rule"):
                self.page.set_viewport_size(viewport)
                m = self.flip(CONTENT)
                self.assertEqual(m["count"], 3, f"{name}: the patch lost a line")
                self.assertTrue(m["same"], f"{name}: the lines were rebuilt, not patched")
                self.assertIn(
                    "term-rule", m["cls"][0],
                    f"{name}: a prose row turned into a rule but was not classified")
                self.assertAlmostEqual(
                    m["one"], m["line"], delta=0.5,
                    msg=f"{name}: the ex-prose row shrank to {m['one']}px, not the one line of "
                        f"{m['line']}px")
                self.assertNotIn(
                    "term-rule", m["cls"][1],
                    f"{name}: a rule row turned into prose but kept the class")
                self.assertGreater(
                    m["two"], m["line"] * 1.5,
                    f"{name}: the ex-rule row did not grow into prose ({m['two']}px against one "
                    f"line of {m['line']}px)")
            self.page.set_viewport_size(PHONE)


if __name__ == "__main__":
    unittest.main()
