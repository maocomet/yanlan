# Yanlan repository guidance for Codex

Before development, investigation, review, or release work, read and apply [开发与发布必读](docs/development-and-release.md). It is the current shared guidance for baseline checks, data/service protection, scoped testing, disk/backup retention, and risk-based release/rollback. Small updates do **not** automatically require a new full backup, full restore rehearsal, full CI, or Android build. Follow current user authorization and preserve real data; historical reports are not blanket instructions for every future release.

When a task creates, changes, reviews, or fixes **any user-facing UI/UX** (Web, PWA, Android/WebView, chat, reading room, settings, navigation, components, layout, styling, motion, or accessibility), **read and apply** `.agents/skills/yanlan-ui-design/SKILL.md` before making design/implementation decisions. Read its relevant `references/` files as the task requires. This rule applies even when the user does not explicitly name the skill.

Shared UI behavior must be checked in both the original hand-drawn and Physics styles. Follow the [shared rules](.agents/skills/yanlan-ui-design/shared.md) and the appropriate visual references.

For backend-only work, do not force UI design tasks into scope.

The UI skill is a guardrail, not authorization to redesign unrelated screens, install packages, change production configuration, deploy, or override the user's specific requirements. Inspect existing design tokens/components and the real frontend first; if unavailable, disclose that limitation rather than inventing details. Verify real interactions and screen sizes, and report untested areas accurately.
