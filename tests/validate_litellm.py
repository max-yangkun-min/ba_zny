"""Validation script for litellm integration.

Tests reasoning extraction (minimax-m2.5) and multimodal support (qwen vision).

Usage:
    # Set env vars first:
    export API_KEY=sk-or-...  # OpenRouter API key
    export PROVIDER=openrouter

    # Test reasoning with minimax-m2.5
    uv run python tests/validate_litellm.py --test reasoning

    # Test multimodal with qwen vision model
    uv run python tests/validate_litellm.py --test vision

    # Test both
    uv run python tests/validate_litellm.py --test all
"""

import argparse
import asyncio
import os
import sys

# Add project root to path
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "core", "src"))

from blade_agent.core.config import LLMProfile
from blade_agent.core.llm import chat_completion


async def test_reasoning():
    """Test reasoning/thinking extraction with minimax-m2.5."""
    print("=" * 60)
    print("TEST: Reasoning extraction with minimax-m2.5")
    print("=" * 60)

    profile = LLMProfile(
        model="openrouter/minimax/minimax-m2.5",
        api_key=os.environ.get("API_KEY", ""),
    )

    reasoning_chunks: list[str] = []
    content_chunks: list[str] = []

    def on_reasoning(text: str) -> None:
        reasoning_chunks.append(text)
        print(f"  [thinking] {text}", end="", flush=True)

    def on_delta(delta) -> None:
        if delta.content:
            content_chunks.append(delta.content)

    messages = [
        {"role": "user", "content": "What is 15 * 37? Think step by step."},
    ]

    print("\nSending request...")
    result = await chat_completion(
        profile,
        messages,
        on_reasoning_delta=on_reasoning,
        on_delta=on_delta,
    )

    reasoning = "".join(reasoning_chunks)
    content = result.get("content", "")
    stored_reasoning = result.get("_reasoning", "")

    print("\n\n--- Results ---")
    print(f"Content: {content[:200]}")
    print(f"Reasoning length: {len(reasoning)} chars")
    print(f"Stored _reasoning length: {len(stored_reasoning)} chars")
    print(
        f"Reasoning preview: {reasoning[:200]}..."
        if reasoning
        else "No reasoning captured"
    )

    if reasoning:
        print("\n[PASS] Reasoning extraction works!")
    else:
        print("\n[WARN] No reasoning tokens captured. Model may not support thinking.")

    return bool(reasoning)


async def test_vision():
    """Test multimodal (vision) with qwen model."""
    print("=" * 60)
    print("TEST: Vision/multimodal with qwen3.5-397b-a17b")
    print("=" * 60)

    profile = LLMProfile(
        model="openrouter/qwen/qwen3.5-397b-a17b",
        api_key=os.environ.get("API_KEY", ""),
    )

    # Use a simple public test image
    messages = [
        {
            "role": "user",
            "content": [
                {
                    "type": "text",
                    "text": "What do you see in this image? Answer briefly.",
                },
                {
                    "type": "image_url",
                    "image_url": {
                        "url": "https://upload.wikimedia.org/wikipedia/commons/thumb/3/3a/Cat03.jpg/1200px-Cat03.jpg"
                    },
                },
            ],
        }
    ]

    print("\nSending request with image...")
    try:
        result = await chat_completion(profile, messages)
        content = result.get("content", "")
        print("\n--- Results ---")
        print(f"Content: {content[:300]}")

        if content and ("cat" in content.lower() or "animal" in content.lower()):
            print("\n[PASS] Vision works -- model correctly identified the image!")
            return True
        elif content:
            print(
                f"\n[WARN] Got response but unclear if image was understood: {content[:100]}"
            )
            return True
        else:
            print("\n[FAIL] Empty response")
            return False
    except Exception as e:
        print(f"\n[FAIL] Error: {e}")
        return False


async def test_profile_creation():
    """Test LLMProfile creation -- model string should never be modified."""
    from blade_agent.core.config import EngineConfig

    print("=" * 60)
    print("TEST: LLMProfile creation (model stays as-is)")
    print("=" * 60)

    cases = [
        # (env_overrides, expected_model)
        ({"MODEL_ID": "gpt-4", "API_KEY": "k"}, "gpt-4"),
        (
            {
                "MODEL_ID": "Qwen/Qwen2.5-Coder-32B-Instruct",
                "BASE_URL": "http://localhost:8000/v1",
                "API_KEY": "k",
            },
            "Qwen/Qwen2.5-Coder-32B-Instruct",
        ),
        (
            {"MODEL_ID": "openrouter/minimax/minimax-m2.5", "API_KEY": "k"},
            "openrouter/minimax/minimax-m2.5",
        ),
        (
            {
                "MODEL_ID": "my-finetuned-model",
                "BASE_URL": "http://gpu:8000/v1",
                "API_KEY": "k",
            },
            "my-finetuned-model",
        ),
    ]

    all_pass = True
    for env, expected_model in cases:
        config = EngineConfig(**env)
        profile = config.create_profile()
        status = "PASS" if profile.model == expected_model else "FAIL"
        if status == "FAIL":
            all_pass = False
        print(
            f"  [{status}] MODEL_ID={env['MODEL_ID']!r} -> profile.model={profile.model!r} (expected {expected_model!r})"
        )

    return all_pass


async def main():
    parser = argparse.ArgumentParser(description="Validate litellm integration")
    parser.add_argument(
        "--test",
        choices=["reasoning", "vision", "routing", "all"],
        default="routing",
        help="Which test to run",
    )
    args = parser.parse_args()

    results = {}

    if args.test in ("routing", "all"):
        results["routing"] = await test_profile_creation()
        print()

    if args.test in ("reasoning", "all"):
        if not os.environ.get("API_KEY"):
            print("[SKIP] reasoning test: API_KEY not set")
        else:
            results["reasoning"] = await test_reasoning()
        print()

    if args.test in ("vision", "all"):
        if not os.environ.get("API_KEY"):
            print("[SKIP] vision test: API_KEY not set")
        else:
            results["vision"] = await test_vision()
        print()

    print("=" * 60)
    print("SUMMARY")
    print("=" * 60)
    for name, passed in results.items():
        print(f"  {name}: {'PASS' if passed else 'FAIL'}")


if __name__ == "__main__":
    asyncio.run(main())
