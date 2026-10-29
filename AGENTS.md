# Yanlan repository guidance for Codex

When a task creates, changes, reviews, or fixes **any user-facing UI/UX** (Web, PWA, Android/WebView, chat, reading room, settings, navigation, components, layout, styling, motion, or accessibility), **read and apply** `.agents/skills/yanlan-ui-design/SKILL.md` before making design/implementation decisions. Read its relevant `references/` files as the task requires. This rule applies even when the user does not explicitly name the skill.

For backend-only work, do not force UI design tasks into scope.

The UI skill is a guardrail, not authorization to redesign unrelated screens, install packages, change production configuration, deploy, or override the user's specific requirements. Inspect existing design tokens/components and the real frontend first; if unavailable, disclose that limitation rather than inventing details. Verify real interactions and screen sizes, and report untested areas accurately.
