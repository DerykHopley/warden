// A GitHub repo's `owner/name`, as Warden takes one from its settings, from a repo's `html_url` and from GitHub's
// `full_name`: owner names are letters, digits, hyphens and an Enterprise Managed User's `_`, and repo names add `.`,
// but are never `.` or `..`, which would step out of a REST path built from them. The lengths are looser than
// GitHub's: the pattern only keeps a call's path to one repo.
const OWNER_SLASH_NAME = String.raw`([A-Za-z0-9_-]{1,100})\/(?!\.\.?$)([A-Za-z0-9._-]{1,100})`;

/** `owner/name` and nothing more, the owner and the name captured. */
export const REPO_FULL_NAME = new RegExp(`^${OWNER_SLASH_NAME}$`);

/** A repo's `html_url`: `https://github.com/<owner>/<name>` and nothing more, the owner and the name captured. */
export const REPO_URL = new RegExp(String.raw`^https:\/\/github\.com\/${OWNER_SLASH_NAME}$`);
