#!/usr/bin/env python3
"""Verify and run an offline publication-preserving rollback on a settled host."""

import argparse
from pathlib import Path
import re
from runpy import run_path
import subprocess


def rollback(root, edge, bootstrap, run=subprocess.run):
    with bootstrap['lock'](root):
        bootstrap['settled'](root, edge)
        bootstrap['require']((root / 'production-enabled').is_file(), 'Production is not enabled')
        current = bootstrap['record'](root, 'current')
        prior = bootstrap['record'](root, 'previous')
        bootstrap['require'](current and prior, 'Both accepted deployment records are required')
        tool = bootstrap['for_record'](root, current)
        bootstrap['for_record'](root, prior)
        node, environment = bootstrap['node_runtime']()
        container = bootstrap['regular'](root / 'edge-container').decode().strip()
        bootstrap['require'](re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*', container), 'Invalid edge container')
        args = [str(node), str(tool / 'deploy.mjs'), 'rollback-offline',
                '--tool-bundle', str(tool), '--root', str(root),
                '--edge-directory', str(edge), '--edge-container', container]
        status = run(args, env=environment, stdin=subprocess.DEVNULL, check=False).returncode
        # A pending or uncertain outcome belongs to the interrupted-deployment runbook.
        if not (root / 'state/deploy.lock').exists() and not (root / 'state/production/pending.json').exists():
            active = bootstrap['record'](root, 'current')
            bootstrap['for_record'](root, active)
            bootstrap['activate'](root, active['release']['sourceCommit'])
        return status


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path('/srv/nurevolution'))
    parser.add_argument('--edge-directory', type=Path, default=Path('/srv/edge/config'))
    args = parser.parse_args()
    try:
        return rollback(args.root, args.edge_directory, run_path('/usr/local/lib/nurevolution/bootstrap.py'))
    except (ValueError, KeyError, OSError) as error:
        parser.exit(1, str(error) + '\n')


if __name__ == '__main__':
    raise SystemExit(main())
