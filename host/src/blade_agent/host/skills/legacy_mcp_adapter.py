#!/usr/bin/env python3
"""Compatibility launcher for the Go-backed legacy Skill MCP adapter."""

from __future__ import annotations

import argparse
import os


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--skill", required=True)
    args = parser.parse_args()
    os.execvp("blade", ["blade", "mcp", "legacy", "--skill", args.skill])


if __name__ == "__main__":
    main()
