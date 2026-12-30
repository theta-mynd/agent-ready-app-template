export const UPSTREAM_REPO = 'theta-mynd/agent-ready-app-template';
export const UPSTREAM_REPO_URL = `https://github.com/${UPSTREAM_REPO}`;
export const UPSTREAM_ISSUES_URL = `${UPSTREAM_REPO_URL}/issues`;

export const UPSTREAM_FEEDBACK_SKILL_NAME = 'arat-feedback';
export const UPSTREAM_FEEDBACK_SKILL_PATH = `.agents/skills/${UPSTREAM_FEEDBACK_SKILL_NAME}/SKILL.md`;
export const MANAGED_BLOCK_START = '<!-- BEGIN AGENT-READY-APP-TEMPLATE MANAGED -->';
export const MANAGED_BLOCK_END = '<!-- END AGENT-READY-APP-TEMPLATE MANAGED -->';

export function upstreamFeedbackSkillContent(): string {
	return `---
name: ${UPSTREAM_FEEDBACK_SKILL_NAME}
description: Drafts and (with explicit user approval) files sanitized upstream GitHub Issues to ${UPSTREAM_REPO} when a template-originated bug, typo, broken link, IaC/CLI defect, or documentation issue is discovered in a repository derived from agent-ready-app-template.
---

# ${UPSTREAM_FEEDBACK_SKILL_NAME}

Report template-originated defects back to the upstream template repository [\`${UPSTREAM_REPO}\`](${UPSTREAM_REPO_URL}) safely so future projects and AI agents benefit from fixes.

## When to Use

Use this skill when you encounter an issue that originates from \`agent-ready-app-template\` itself, such as:
- Bugs in scaffolded BFF, Rust API, Tauri native shell, IaC (Terraform / AWS CDK / Azure Bicep), Docker/Compose, or CI workflows
- Broken links, typos, outdated instructions, or inaccurate documentation copied from the template
- Bugs or friction in \`bun run init\` or \`bunx github:${UPSTREAM_REPO}\` scaffolding behavior

Do **not** use this skill for bugs caused by project-specific features or custom modifications made only in this downstream repository.

## Mandatory Safety Guardrails

1. **Require explicit human approval before filing:**
   - Never run \`gh issue create\` or submit an Issue to the public upstream repository automatically.
   - Always present the drafted Issue title and body to the user first, and only file it after explicit confirmation.
2. **Sanitize all downstream / private information:**
   - This repository may be private or contain proprietary / customer information.
   - Strip all secrets, credentials, internal hostnames/domains, project/customer names, and proprietary business logic before proposing an Issue.
   - Reduce code snippets and reproduction steps to minimal, template-only examples.
3. **Check for duplicates first:**
   - Search existing issues at ${UPSTREAM_ISSUES_URL} (e.g., \`gh issue list --repo ${UPSTREAM_REPO} --search "<keywords>"\`) before drafting a new one.

## Workflow

1. Confirm the defect originates from \`agent-ready-app-template\` rather than downstream customizations.
2. Check existing upstream issues at ${UPSTREAM_ISSUES_URL} to avoid duplicates.
3. Draft a sanitized Issue using the template below and show it to the user for approval.
4. Only after the user approves, create the Issue (or provide the ready-to-paste markdown if \`gh\` is unavailable):
   \`\`\`bash
   gh issue create --repo ${UPSTREAM_REPO} --title "<title>" --body "<sanitized body>"
   \`\`\`

## Recommended Issue Template

- **Summary:** Concise description of the bug, typo, or broken behavior
- **Template Context:** Component (\`web\` / \`api\` / \`native\` / \`desktop-local\` / \`infra\` / \`cli\` / \`docs\`), architecture variant (\`light\` / \`standard\`), and cloud (\`gcp\` / \`aws\` / \`azure\`)
- **Location:** File path(s) relative to the template repository
- **Observed vs. Expected Behavior:** What happened and what should happen instead
- **Minimal Reproduction / Suggested Fix:** Sanitized steps or proposed fix (if known)
`;
}

export interface ManagedAgentsSectionOptions {
	/** Standard projects: also say how to add an optional module (see ADR-0009). */
	optionalModules?: boolean;
}

export function managedAgentsSection(options: ManagedAgentsSectionOptions = {}): string {
	const optionalModules = options.optionalModules
		? `

## Optional Modules

Optional modules of the Standard architecture can be added later. \`.arat.json\` records the installed ones; keep it and the \`arat:module:*\` comments, which mark where a module plugs in.

\`\`\`bash
bunx github:${UPSTREAM_REPO} add --list
bunx github:${UPSTREAM_REPO} add <module> --dry-run
\`\`\``
		: '';
	return `${MANAGED_BLOCK_START}
## Upstream Template Feedback (\`agent-ready-app-template\`)

This repository includes components derived from [\`${UPSTREAM_REPO}\`](${UPSTREAM_REPO_URL}).
If you find a template-originated bug, typo, broken link, or IaC/CLI issue while working in this repository, use the \`${UPSTREAM_FEEDBACK_SKILL_NAME}\` skill ([${UPSTREAM_FEEDBACK_SKILL_PATH}](./${UPSTREAM_FEEDBACK_SKILL_PATH})) to draft and (with explicit user approval) report a sanitized upstream GitHub Issue.${optionalModules}
${MANAGED_BLOCK_END}`;
}

export function upsertManagedAgentsSection(
	existingContent: string | null,
	options: ManagedAgentsSectionOptions = {}
): string {
	const block = managedAgentsSection(options);

	if (existingContent === null || existingContent.trim().length === 0) {
		return `# Agent Guidelines\n\n${block}\n`;
	}

	const startIdx = existingContent.indexOf(MANAGED_BLOCK_START);
	const endIdx = existingContent.indexOf(MANAGED_BLOCK_END);

	if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
		const before = existingContent.slice(0, startIdx);
		const after = existingContent.slice(endIdx + MANAGED_BLOCK_END.length);
		const combined = `${before}${block}${after}`;
		return combined.endsWith('\n') ? combined : `${combined}\n`;
	}

	const trimmedEnd = existingContent.replace(/\s+$/, '');
	return `${trimmedEnd}\n\n${block}\n`;
}
