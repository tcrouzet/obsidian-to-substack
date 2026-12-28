import { t } from './i18n';
import { requestUrl, RequestUrlParam } from 'obsidian';

export interface PostNode {
	type: string;
	text?: string;
	attrs?: Record<string, string | number | boolean>;
	marks?: { type: string; attrs?: Record<string, string> }[];
	content?: PostNode[];
}

export interface PostContent {
	title: string;
	subtitle: string;
	body: PostNode;
}

export interface Newsletter {
	name: string;
	subdomain: string;
}

export interface NewsletterSection {
	id: number;
	name: string;
}

export interface SubstackAccount {
	name: string;
	newsletters: Newsletter[];
}

export class SubstackError extends Error {
	constructor(message: string, readonly status?: number) {
		super(message);
	}
}

export function normalizeSession(value: string): string {
	const session = value.trim().replace(/^cookie:\s*/i, '');
	if (!session || Array.from(session).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
		throw new SubstackError(t('emptySession'));
	}
	if (session.split(';').some(part => part.trim().startsWith('substack.sid='))) {
		if (!session.split(';').every(part => /^[^\s=;]+=[^\s;]+$/.test(part.trim()))) {
			throw new SubstackError(t('invalidSession'));
		}
		return session;
	}
	if (/[\s;]/.test(session)) throw new SubstackError(t('invalidSession'));
	return `substack.sid=${session}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseAccount(value: unknown): SubstackAccount {
	if (!isRecord(value) || !Array.isArray(value.publicationUsers)) {
		throw new SubstackError(t('unexpectedProfile'));
	}
	const newsletters = new Map<string, Newsletter>();
	for (const membership of value.publicationUsers) {
		const publication: unknown = isRecord(membership) ? membership.publication : undefined;
		if (!isRecord(publication) || typeof publication.subdomain !== 'string' ||
			!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(publication.subdomain)) {
			throw new SubstackError(t('invalidNewsletterResponse'));
		}
		newsletters.set(publication.subdomain, {
			name: typeof publication.name === 'string' && publication.name.trim() ? publication.name : publication.subdomain,
			subdomain: publication.subdomain
		});
	}
	return {
		name: typeof value.name === 'string' && value.name.trim() ? value.name : t('substackAccount'),
		newsletters: [...newsletters.values()]
	};
}

async function request(session: string, options: RequestUrlParam, timeoutMs = 15000): Promise<unknown> {
	const cookie = normalizeSession(session);
	const publishingNote = options.url === 'https://substack.com/api/v1/comment/feed';
	const publishingDraft = options.method === 'POST' && options.url.endsWith('/publish');
	const uncertainMessage = t(publishingNote ? 'notePublicationUncertain' : publishingDraft ? 'draftPublicationUncertain' : 'draftCreationUncertain');
	let response;
	let timeout: number | undefined;
	try {
		response = await Promise.race([requestUrl({
			...options,
			headers: { 'Content-Type': 'application/json', ...options.headers, Cookie: cookie },
			throw: false
		}), new Promise<never>((_resolve, reject) => {
			timeout = window.setTimeout(() => reject(new SubstackError(options.method === 'POST' ? uncertainMessage : t('substackTimeout'))), timeoutMs);
		})]);
	} catch (error) {
		if (error instanceof SubstackError) throw error;
		if (options.method === 'POST') throw new SubstackError(uncertainMessage);
		throw new SubstackError(t('substackConnectionFailed'));
	} finally {
		if (timeout !== undefined) window.clearTimeout(timeout);
	}
	if (response.status === 401 || response.status === 403) {
		if (options.method === 'POST' && response.status === 403) throw new SubstackError(t(publishingNote ? 'notePermissionDenied' : publishingDraft ? 'draftPublicationDenied' : 'draftPermissionDenied'), response.status);
		throw new SubstackError(t('sessionExpired'), response.status);
	}
	if (response.status === 429) {
		throw new SubstackError(t('tooManyRequests'));
	}
	if (response.status < 200 || response.status >= 300) {
		if (publishingDraft) throw new SubstackError(t(response.status >= 400 && response.status < 500 ? 'draftPublicationFailed' : 'draftPublicationUncertain'), response.status);
		if (publishingNote && response.status >= 400 && response.status < 500) throw new SubstackError(t('notePublicationFailed', { status: String(response.status) }), response.status);
		if (options.method === 'POST') throw new SubstackError(t(publishingNote ? 'notePublicationUncertain' : 'draftCreationUnconfirmed'));
		throw new SubstackError(t('substackUnavailable'));
	}
	try {
		const result: unknown = response.json;
		return result;
	} catch {
		if (publishingDraft) throw new SubstackError(t('draftPublicationUncertain'));
		if (options.method === 'POST') throw new SubstackError(t(publishingNote ? 'notePublicationUncertain' : 'draftResponseUnreadable'));
		throw new SubstackError(t('responseUnreadable'));
	}
}

export async function getAccount(session: string): Promise<SubstackAccount> {
	return parseAccount(await request(session, { url: 'https://substack.com/api/v1/user/profile/self', method: 'GET' }));
}

export async function getSections(session: string, newsletter: Newsletter): Promise<NewsletterSection[]> {
	if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(newsletter.subdomain)) throw new SubstackError(t('invalidNewsletter'));
	const result = await request(session, { url: `https://${newsletter.subdomain}.substack.com/api/v1/publication/sections`, method: 'GET' });
	const sections: unknown = Array.isArray(result) ? result : isRecord(result) ? result.sections : undefined;
	if (!Array.isArray(sections)) throw new SubstackError(t('categoriesFailed'));
	const available: NewsletterSection[] = [];
	for (const section of sections) {
		if (!isRecord(section) || typeof section.id !== 'number' || !Number.isSafeInteger(section.id) || section.id <= 0 || typeof section.name !== 'string' || !section.name.trim()) throw new SubstackError(t('categoriesFailed'));
		if (section.is_live !== false) available.push({ id: section.id, name: section.name });
	}
	return available;
}

export async function saveDraftSection(session: string, newsletter: Newsletter, draftId: string, sectionId: number | null): Promise<void> {
	if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(newsletter.subdomain) || !/^[a-zA-Z0-9_-]+$/.test(draftId)) throw new SubstackError(t('invalidNewsletter'));
	if (sectionId !== null && (!Number.isSafeInteger(sectionId) || sectionId <= 0)) throw new SubstackError(t('invalidCategory'));
	const url = `https://${newsletter.subdomain}.substack.com/api/v1/drafts/${draftId}`;
	const saved = await request(session, { url, method: 'PUT', body: JSON.stringify({ draft_section_id: sectionId, section_chosen: true }) });
	if (!isRecord(saved) || String(saved.id) !== draftId || saved.draft_section_id !== sectionId) throw new SubstackError(t('categorySaveFailed'));
}

export async function publishDraft(session: string, newsletter: Newsletter, draftId: string, sectionId: number | null): Promise<string> {
	await saveDraftSection(session, newsletter, draftId, sectionId);
	const url = `https://${newsletter.subdomain}.substack.com/api/v1/drafts/${draftId}`;
	await request(session, { url: `${url}/publish`, method: 'POST', body: JSON.stringify({ send: true, share_automatically: false }) });
	try {
		const published = await request(session, { url, method: 'GET' });
		if (!isRecord(published) || String(published.id) !== draftId || published.is_published !== true || typeof published.slug !== 'string' || !published.slug.trim()) throw new Error();
		return `https://${newsletter.subdomain}.substack.com/p/${encodeURIComponent(published.slug)}`;
	} catch { throw new SubstackError(t('draftPublicationUncertain')); }
}

const NOTE_CHARACTER_LIMIT = 9999;

// Substack counts the text plus a blank line (two characters) before every block, lists and list items included.
function noteLength(node: PostNode): number {
	const separator = node.type === 'text' || node.type === 'doc' ? 0 : 2;
	return (node.content || []).reduce((total, child) => total + noteLength(child), separator + (node.text?.length || 0));
}

export async function publishNote(session: string, body: PostNode): Promise<string> {
	const images = new Set<string>();
	let hasText = false;
	const linkHref = (node: PostNode): string | undefined => node.type === 'text' ? node.marks?.find(mark => mark.type === 'link' && /^(https?:\/\/|mailto:|#)/i.test(mark.attrs?.href || ''))?.attrs?.href : undefined;
	const convert = (node: PostNode): PostNode | null => {
		if (node.type === 'image2') {
			const src = node.attrs?.src;
			if (typeof src !== 'string') throw new SubstackError(t('imageEmbedFailed'));
			if (src.startsWith('data:')) {
				if (!/^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/]+={0,2}$/i.test(src)) throw new SubstackError(t('invalidEncodedImage'));
			} else {
				const url = new URL(src);
				if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new SubstackError(t('imageEmbedFailed'));
			}
			images.add(src);
			return null;
		}
		if (node.text?.trim()) hasText = true;
		if (node.type === 'hardBreak') return { type: 'text', text: '\n' };
		if (node.type === 'horizontal_rule') return { type: 'paragraph', content: [{ type: 'text', text: '---' }] };
		const content = node.content?.reduce<PostNode[]>((children, child, index, siblings) => {
			const converted = convert(child);
			if (!converted) return children;
			children.push(converted);
			const href = linkHref(child);
			if (!href || (siblings[index + 1] && linkHref(siblings[index + 1]) === href)) return children;
			let start = index;
			while (start > 0 && linkHref(siblings[start - 1]) === href) start--;
			const label = siblings.slice(start, index + 1).map(part => part.text || '').join('');
			// Substack already turns a bare address such as example.org into a link.
			if (label !== href && label !== href.replace(/^https?:\/\//i, '').replace(/\/$/, '')) children.push({ type: 'text', text: ` (${href})` });
			return children;
		}, []);
		const marks = node.marks?.filter(mark => mark.type !== 'link').map(mark => ({ ...mark, type: mark.type === 'strong' ? 'bold' : mark.type === 'em' ? 'italic' : mark.type }));
		if (node.type === 'heading') return { type: 'paragraph', content: content?.map(child => child.type === 'text' && !child.marks?.some(mark => mark.type === 'bold') ? { ...child, marks: [...child.marks || [], { type: 'bold' }] } : child) };
		if (node.type === 'doc') return { type: 'doc', attrs: { schemaVersion: 'v1' }, content: content?.length ? content : [{ type: 'paragraph' }] };
		return { ...node, ...(content ? { content } : {}), ...(marks ? { marks } : {}) };
	};
	const bodyJson = convert(body) as PostNode;
	if (!hasText && !images.size) throw new SubstackError(t('emptyNote'));
	if (images.size > 20) throw new SubstackError(t('tooManyNoteImages'));
	const length = noteLength(bodyJson) - 2;
	if (length > NOTE_CHARACTER_LIMIT) throw new SubstackError(t('noteTooLong', { length: String(length), limit: String(NOTE_CHARACTER_LIMIT) }));
	const attachmentIds: (string | number)[] = [];
	for (const image of images) {
		try {
			const uploaded = await request(session, { url: 'https://substack.com/api/v1/image', method: 'POST', body: JSON.stringify({ image }) });
			if (!isRecord(uploaded) || typeof uploaded.url !== 'string') throw new Error();
			const url = new URL(uploaded.url);
			if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
			const attachment = await request(session, { url: 'https://substack.com/api/v1/comment/attachment', method: 'POST', body: JSON.stringify({ type: 'image', url: url.href }) });
			if (!isRecord(attachment) || !['string', 'number'].includes(typeof attachment.id) || !/^[a-zA-Z0-9_-]+$/.test(String(attachment.id))) throw new Error();
			attachmentIds.push(attachment.id as string | number);
		} catch { throw new SubstackError(t('noteImageUploadFailed')); }
	}
	const result = await request(session, {
		url: 'https://substack.com/api/v1/comment/feed', method: 'POST',
		body: JSON.stringify({ bodyJson, attachmentIds, replyMinimumRole: 'everyone' })
	});
	if (!isRecord(result) || !['string', 'number'].includes(typeof result.id) || !/^[1-9][0-9]*$/.test(String(result.id))) throw new SubstackError(t('notePublicationUncertain'));
	return `https://substack.com/note/c-${String(result.id)}`;
}

export const DRAFT_LANGUAGES = ['en', 'es', 'de', 'it', 'pt', 'fr'] as const;
export type DraftLanguage = typeof DRAFT_LANGUAGES[number];

function isReadyLanguage(edition: unknown, language: DraftLanguage): boolean {
	if (!isRecord(edition) || edition.language !== language || typeof edition.draft_body !== 'string') return false;
	try {
		const body: unknown = JSON.parse(edition.draft_body);
		return isRecord(body) && body.type === 'doc' && Array.isArray(body.content);
	} catch { return false; }
}

export async function activateDraftLanguages(session: string, newsletter: Newsletter, draftId: string, onProgress: (language: DraftLanguage) => void, selectedLanguages: readonly DraftLanguage[] = DRAFT_LANGUAGES, defaultLanguage?: DraftLanguage): Promise<boolean> {
	const languages = DRAFT_LANGUAGES.filter(language => selectedLanguages.includes(language) && language !== defaultLanguage);
	if (!languages.length) return false;
	if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(newsletter.subdomain) || !/^[a-zA-Z0-9_-]+$/.test(draftId)) throw new SubstackError(t('invalidNewsletter'));
	const baseUrl = `https://${newsletter.subdomain}.substack.com/api/v1`;
	const settings = await request(session, { url: `${baseUrl}/publication_settings`, method: 'GET' });
	if (!isRecord(settings)) throw new SubstackError(t('draftLanguagesFailed'));
	if (settings.additional_post_languages_enabled !== true || settings.auto_translate_enabled === false) return false;
	const url = `${baseUrl}/drafts/${draftId}`;
	const draft = await request(session, { url, method: 'GET' });
	if (!isRecord(draft) || String(draft.id) !== draftId || !Array.isArray(draft.post_translations)) throw new SubstackError(t('draftLanguagesFailed'));
	const detected = draft.language ? draft : await request(session, { url: `${url}/detect-language`, method: 'GET' });
	if (!isRecord(detected) || typeof detected.language !== 'string' || !/^[a-z]{2}(?:-[a-z]{2,4})?$/.test(detected.language)) throw new SubstackError(t('draftLanguagesFailed'));
	const sourceLanguage = detected.language;
	const required = languages.filter(language => language !== sourceLanguage);
	for (const language of required) {
		const existing: unknown = draft.post_translations.find(edition => isRecord(edition) && edition.language === language);
		if (existing) {
			if (!isReadyLanguage(existing, language)) throw new SubstackError(t('draftLanguagesFailed'));
			continue;
		}
		onProgress(language);
		const edition = await request(session, { url: `${url}/translations/${language}`, method: 'POST', body: JSON.stringify({ sourceLanguage }) }, 120000);
		if (!isReadyLanguage(edition, language)) throw new SubstackError(t('draftLanguagesFailed'));
	}
	const confirmed = await request(session, { url, method: 'GET' });
	if (!isRecord(confirmed) || String(confirmed.id) !== draftId || !Array.isArray(confirmed.post_translations)) throw new SubstackError(t('draftLanguagesFailed'));
	const editions = confirmed.post_translations;
	if (!required.every(language => editions.some(edition => isReadyLanguage(edition, language)))) throw new SubstackError(t('draftLanguagesFailed'));
	return true;
}

export async function createDraft(session: string, newsletter: Newsletter, post: PostContent): Promise<string> {
	if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(newsletter.subdomain)) throw new SubstackError(t('invalidNewsletter'));
	const baseUrl = `https://${newsletter.subdomain}.substack.com/api/v1`;
	const images = new Map<string, string>();
	const upload = async (node: PostNode): Promise<PostNode> => {
		let result = node;
		const src = node.type === 'image2' ? node.attrs?.src : undefined;
		if (typeof src === 'string' && src.startsWith('data:')) {
			if (!/^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/]+={0,2}$/i.test(src)) throw new SubstackError(t('invalidEncodedImage'));
			let url = images.get(src);
			if (!url) {
				try {
					const response = await request(session, { url: `${baseUrl}/image`, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `image=${encodeURIComponent(src)}` });
					if (!isRecord(response) || typeof response.url !== 'string') throw new Error();
					const destination = new URL(response.url);
					if (destination.protocol !== 'https:' || destination.username || destination.password) throw new Error();
					url = destination.href;
					images.set(src, url);
				} catch {
					throw new SubstackError(t('imageUploadFailed'));
				}
			}
			result = { ...node, attrs: { ...node.attrs, src: url } };
		}
		if (node.content) {
			const content: PostNode[] = [];
			for (const child of node.content) content.push(await upload(child));
			result = { ...result, content };
		}
		return result;
	};
	const body = await upload(post.body);
	const result = await request(session, {
		url: `${baseUrl}/drafts`,
		method: 'POST',
		body: JSON.stringify({
			draft_title: post.title,
			draft_subtitle: post.subtitle,
			draft_body: JSON.stringify(body),
			draft_bylines: [], audience: 'everyone', type: 'newsletter', section_chosen: false, write_comment_permissions: 'everyone'
		})
	});
	if (!isRecord(result) || !['string', 'number'].includes(typeof result.id) || !/^[a-zA-Z0-9_-]+$/.test(String(result.id))) {
		throw new SubstackError(t('createdDraftUnconfirmed'));
	}
	return `https://${newsletter.subdomain}.substack.com/publish/post/${String(result.id)}`;
}
