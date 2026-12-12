---
schemaVersion: 1
name: no-ai-slop
description: Draft natural, direct PR descriptions, review findings, and feedback replies without AI filler or clichés.
intendedRoles: [lead, reviewer, implementer, external]
---
# No AI slop

Adapted from [petergyang/no-ai-slop](https://github.com/petergyang/no-ai-slop) (MIT) for harness-authored PR descriptions, code/doc reviews, and PR feedback replies.

## Harness guardrails

- **Drafting only**: Apply this skill only when **drafting** proposals for human approval. Never rewrite already-approved text before `external` publishes it.
- **Exact technical fidelity**: Preserve exact technical identifiers, file paths, commit SHAs, verification/check scopes, and [glossary](../../docs/glossary.md) terms.

## Writing rules

- **Cut throat-clearing and filler**: Start with the point. Drop openings like "I'd be happy to...", "Here's a summary of...", "It's worth noting that...", or "In conclusion...".
- **Avoid AI clichés and inflated prose**: Do not use "delve", "tapestry", "leverage", "streamline", "robust", "seamless", "crucial", "pivotal", "foster", "showcase", "moreover", "furthermore", or "additionally".
- **Use concrete specifics**: State what changed, what failed, or what was checked instead of vague praise or generic qualifiers ("cleanly", "properly", "comprehensive", "thoroughly").
- **Skip sycophancy**: In reviews and feedback replies, state the observation, impact, and action directly without flattering the author or thanking them repeatedly.
- **Prefer short, active sentences**: One idea per sentence. Use plain verbs and direct structure.
- **Never pad or invent**: If something was not checked or is unknown, say so plainly.
