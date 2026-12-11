"""Hard validation for LLM-written workspace entity files before turn commits."""
from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path
from typing import Iterable, Optional

import contracts
from shared.adapters import _git, parse_entity
from shared.gitenv import scrubbed_git_env

# index.md / log.md are OKF v0.1 reserved files — listings/history WITHOUT frontmatter, not entities.
_ENTITY_RE = re.compile(r"^kg/entities/(?!(?:.*/)?(?:index|log)\.md$).+\.md$")


def changed_entity_files(work_dir: str | Path, base_sha: Optional[str] = None) -> list[str]:
    """Entity paths changed in the working tree or committed after the turn's starting HEAD.

    ``--untracked-files=all`` is REQUIRED: without it git collapses a fully-untracked directory to a
    single ``?? kg/`` line, hiding the individual new entity files the model just wrote.
    """
    work = Path(work_dir)
    paths: set[str] = set()
    if base_sha:
        committed = subprocess.run(
            ["git", "diff", "--name-only", "-z", "--no-renames", f"{base_sha}..HEAD",
             "--", "kg/entities"],
            cwd=work, env=scrubbed_git_env(), capture_output=True, check=True,
        ).stdout
        paths.update(
            p for p in (os.fsdecode(item) for item in committed.split(b"\0") if item)
            if _ENTITY_RE.match(p)
        )
    status = subprocess.run(
        ["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
        cwd=work, env=scrubbed_git_env(), capture_output=True, check=True,
    ).stdout.split(b"\0")
    index = 0
    while index < len(status):
        record = status[index]
        index += 1
        if not record:
            continue
        state, path = record[:2], record[3:]
        candidates = [os.fsdecode(path)]
        if b"R" in state or b"C" in state:  # -z emits the second rename/copy path as another record
            if index < len(status):
                candidates.append(os.fsdecode(status[index]))
                index += 1
        paths.update(candidate for candidate in candidates if _ENTITY_RE.match(candidate))
    return sorted(paths)


def _first_symlink_ancestor(work_root: Path, rel_path: Path) -> Optional[Path]:
    """Return the first symlink component strictly inside ``work_root`` along ``rel_path``'s parents."""
    cur = work_root
    for part in rel_path.parts[:-1]:
        cur = cur / part
        if cur.is_symlink():
            return cur
    return None


def revalidate_entities(work_dir: str | Path, paths: Optional[Iterable[str]] = None) -> list[tuple[str, str]]:
    """Validate each changed entity's frontmatter against workspace.v1. Returns (path, error) violations."""
    work = Path(work_dir)
    work_r = work.resolve()
    targets = list(paths) if paths is not None else changed_entity_files(work)
    violations: list[tuple[str, str]] = []
    for rel in targets:
        rel_path = Path(rel)
        if not _ENTITY_RE.match(rel) or rel_path.is_absolute() or ".." in rel_path.parts:
            continue
        if _first_symlink_ancestor(work_r, rel_path) is not None:
            violations.append((rel, "entity ancestor directories cannot be symlinks"))
            continue
        f = work_r / rel_path
        if f.is_symlink():
            violations.append((rel, "entity files cannot be symlinks"))
            continue
        if not f.exists():  # deleted — nothing to validate
            continue
        try:
            resolved = f.resolve()
        except (OSError, RuntimeError):
            violations.append((rel, "entity path could not be resolved safely"))
            continue
        if work_r not in resolved.parents:
            violations.append((rel, "entity path escapes workspace root"))
            continue
        try:
            frontmatter, _body = parse_entity(resolved.read_text(encoding="utf-8"))
            contracts.validate_entity_frontmatter(frontmatter)
        except Exception as e:  # schema/YAML/IO failures must all block this write
            violations.append((rel, str(e).splitlines()[0]))
    return violations


def restore_entity_files(work_dir: str | Path, base_sha: Optional[str], paths: Iterable[str]) -> None:
    """Restore rejected entities to their turn-start contents, removing new files from index and disk."""
    import shutil

    work = Path(work_dir)
    work_r = work.resolve()
    for rel in sorted(set(paths)):
        path = Path(rel)
        if not _ENTITY_RE.match(rel) or path.is_absolute() or ".." in path.parts:
            continue
        # Never traverse through a symlinked ancestor directory to unlink, rmtree, or checkout outside work_dir.
        sym_ancestor = _first_symlink_ancestor(work_r, path)
        if sym_ancestor is not None:
            sym_rel = sym_ancestor.relative_to(work_r).as_posix()
            try:
                _git(work_r, "rm", "-f", "--cached", "--ignore-unmatch", "--", sym_rel)
            except RuntimeError:
                pass
            sym_ancestor.unlink(missing_ok=True)
        target = work_r / path
        had_baseline = False
        if base_sha:
            try:
                _git(work_r, "cat-file", "-e", f"{base_sha}:{rel}")
            except RuntimeError:
                pass
            else:
                _git(work_r, "checkout", base_sha, "--", rel)
                had_baseline = True
        if had_baseline:
            continue
        try:
            _git(work_r, "rm", "-f", "--cached", "--ignore-unmatch", "--", rel)
        except RuntimeError:
            pass
        if _first_symlink_ancestor(work_r, path) is not None:
            continue
        if target.is_symlink():
            target.unlink(missing_ok=True)
            continue
        try:
            resolved = target.resolve()
        except (OSError, RuntimeError):
            continue
        if work_r not in resolved.parents:
            continue
        if target.is_file():
            target.unlink(missing_ok=True)
        elif target.is_dir():
            shutil.rmtree(target)
