"""The ``sense`` CLI: ``check`` and a dry ``run`` of the shipped example plan."""

import json
from pathlib import Path

from sense.cli import main

HN = Path(__file__).resolve().parents[2] / "examples" / "plans" / "hn.txt"


def test_check_prints_canonical_lines_and_fails_on_a_bad_one(tmp_path, capsys):
    assert main(["check", str(HN)]) == 0
    assert "go https://news.ycombinator.com/" in capsys.readouterr().out

    bad = tmp_path / "bad.txt"
    bad.write_text('at "a"\nclick the button\n')
    assert main(["check", str(bad)]) == 1
    captured = capsys.readouterr()
    assert captured.out == 'at "a"\n'
    assert 'unknown action "click"' in captured.err


def test_dry_run_walks_the_example_plan(tmp_path, capsys):
    record = tmp_path / "hn.json"
    assert main(["run", str(HN), "--executor", "stdout", "--record", str(record)]) == 0
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert events[-1]["type"] == "ended"
    assert events[-1]["end"] == "done"
    assert json.loads(record.read_text())["lines"]


def test_usage_errors_exit_2(capsys):
    assert main(["run", "--executor", "selenium"]) == 2
    assert main([]) == 2
    capsys.readouterr()
