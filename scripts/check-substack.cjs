const assert = require('node:assert/strict');
const { runInNewContext } = require('node:vm');
const { buildSync } = require('esbuild');

module.exports = (async () => {
	const requests = [];
	let respond;
	let language = 'fr';
	const timers = new Map();
	let timerId = 0;
	const secrets = new Map();
	class Plugin {
		constructor() {
			this.app = { secretStorage: {
				getSecret: key => secrets.get(key) ?? null,
				setSecret: (key, value) => secrets.set(key, value)
			}, workspace: { on: () => ({}) } };
			this.saved = null;
		}
		async loadData() { return this.saved; }
		async saveData(value) { this.saved = value; }
		addSettingTab(tab) { this.tab = tab; }
		register(callback) { this.cleanup = callback; }
		registerEvent() {}
		registerObsidianProtocolHandler() {}
	}
	class PluginSettingTab {
		constructor(app, plugin) { this.app = app; this.plugin = plugin; }
		update() {}
		async setControlValue(key, value) {
			this.plugin.settings[key] = value;
			await this.plugin.saveData(this.plugin.settings);
		}
	}
	const moduleForCheck = { exports: {} };
	runInNewContext(buildSync({
		stdin: { contents: "export { default } from './plugin/main'; export * from './plugin/substack'; export * from './plugin/i18n';", resolveDir: process.cwd(), loader: 'ts' },
		bundle: true, write: false, format: 'cjs', external: ['obsidian'], loader: { '.svg': 'text' }
	}).outputFiles[0].text, {
		module: moduleForCheck,
		exports: moduleForCheck.exports,
		URL,
		window: {
			setTimeout: (callback, delay) => {
				assert.equal(delay, requests.at(-1)?.url.includes('/translations/') ? 120000 : 15000);
				const id = ++timerId;
				timers.set(id, callback);
				return id;
			},
			clearTimeout: id => timers.delete(id)
		},
		require: name => {
			assert.equal(name, 'obsidian');
			return { Plugin, PluginSettingTab, Modal: class {}, Notice: class {}, addIcon() {}, getLanguage: () => language, Platform: { isDesktopApp: false }, requestUrl: async request => {
				requests.push(request);
				return respond(request);
			} };
		}
	});
	const { normalizeSession, parseAccount, getAccount, createDraft, publishNote, activateDraftLanguages, getSections, saveDraftSection, publishDraft, setLocale } = moduleForCheck.exports;
	setLocale('fr');
	const profile = { name: 'Compte de test', publicationUsers: [
		{ publication: { name: 'Première newsletter', subdomain: 'premiere' } },
		{ publication: { name: 'Deuxième newsletter', subdomain: 'deuxieme' } },
		{ publication: { name: 'Première newsletter', subdomain: 'premiere' } }
	], subscriptions: [{ publication: { subdomain: 'lecture-seulement' } }] };
	for (const [input, expected] of [
		[' token== ', 'substack.sid=token=='],
		['substack.sid=token', 'substack.sid=token'],
		['Cookie: substack.sid=token; connect.sid=other', 'substack.sid=token; connect.sid=other']
	]) assert.equal(normalizeSession(input), expected);
	for (const input of ['', 'substack.sid=', 'substack.sid=token\r\nOther: value', 'invalid session', 'other=value; bad']) {
		assert.throws(() => normalizeSession(input), /session Substack/);
	}
	for (let code = 0; code < 32; code++) assert.throws(() => normalizeSession(`token${String.fromCharCode(code)}value`), /session Substack/);
	assert.throws(() => normalizeSession(`token${String.fromCharCode(127)}value`), /session Substack/);
	const account = parseAccount(profile);
	assert.equal(account.name, profile.name);
	assert.equal(account.newsletters.map(item => item.subdomain).join(','), 'premiere,deuxieme');
	assert.equal(parseAccount({ publicationUsers: [] }).newsletters.length, 0);
	assert.equal(parseAccount({ publicationUsers: [{ publication: { subdomain: 'sans-nom' } }] }).newsletters[0].name, 'sans-nom');
	for (const invalid of [null, [], {}, { publicationUsers: {} }, { publicationUsers: [null] },
		{ publicationUsers: [{ publication: { subdomain: 'legitime.substack.com@autre.example' } }] }]) {
		assert.throws(() => parseAccount(invalid), /Substack/);
	}
	respond = () => ({ status: 200, json: profile });
	assert.equal((await getAccount('token')).newsletters.length, 2);
	const request = requests.at(-1);
	assert.equal(request.url, 'https://substack.com/api/v1/user/profile/self');
	assert.equal(request.method, 'GET');
	assert.equal(request.headers.Cookie, 'substack.sid=token');
	assert.equal(request.throw, false);
	for (const [status, message] of [[401, /refusée ou expirée/], [403, /refusée ou expirée/], [429, /trop de demandes/], [500, /indisponible/]]) {
		respond = () => ({ status, text: 'private server details' });
		const before = requests.length;
		await assert.rejects(getAccount('token'), message);
		assert.equal(requests.length, before + 1);
		if (status === 401 || status === 403) await assert.rejects(getAccount('token'), error => error.status === status);
	}
	respond = () => { throw new Error('private request details'); };
	await assert.rejects(getAccount('token'), /Impossible de joindre Substack/);
	respond = () => ({ status: 200, get json() { throw new Error('private HTML response'); } });
	await assert.rejects(getAccount('token'), /illisible/);
	respond = () => ({ status: 200, json: {} });
	await assert.rejects(getAccount('token'), /profil inattendu/);
	assert.equal(timers.size, 0, 'Completed requests must clear the deadline');
	respond = () => new Promise(() => {});
	const timedOut = getAccount('token');
	assert.equal(timers.size, 1);
	[...timers.values()][0]();
	await assert.rejects(timedOut, /Substack ne répond pas/);
	assert.equal(timers.size, 0, 'Timed out requests must clear the deadline');
	const newsletter = { name: 'Newsletter choisie', subdomain: 'choisie' };
	const post = { title: 'Un titre', subtitle: 'Un chapeau', body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Texte.' }] }] } };
	respond = () => ({ status: 200, json: { id: 123 } });
	assert.equal(await createDraft('token', newsletter, post), 'https://choisie.substack.com/publish/post/123');
	const draftRequest = requests.at(-1);
	assert.equal(draftRequest.url, 'https://choisie.substack.com/api/v1/drafts');
	assert.equal(draftRequest.method, 'POST');
	assert.equal(draftRequest.headers.Cookie, 'substack.sid=token');
	assert.equal(draftRequest.headers['Content-Type'], 'application/json');
	assert.deepEqual(JSON.parse(draftRequest.body), { draft_title: post.title, draft_subtitle: post.subtitle, draft_body: JSON.stringify(post.body), draft_bylines: [], audience: 'everyone', type: 'newsletter', section_chosen: false, write_comment_permissions: 'everyone' });
	const beforeInvalid = requests.length;
	await assert.rejects(createDraft('token', { subdomain: 'substack.com@attacker.invalid' }, post), /invalide/);
	assert.equal(requests.length, beforeInvalid);
	respond = () => ({ status: 200, json: {} });
	await assert.rejects(createDraft('token', newsletter, post), /Vérifiez vos brouillons/);
	for (const [status, message] of [[403, /droits du compte/], [500, /Vérifiez vos brouillons/]]) {
		respond = () => ({ status });
		await assert.rejects(createDraft('token', newsletter, post), message);
	}
	let postSent;
	const posting = new Promise(resolve => { postSent = resolve; });
	respond = () => { postSent(); return new Promise(() => {}); };
	const uncertainDraft = createDraft('token', newsletter, post);
	await posting;
	[...timers.values()][0]();
	await assert.rejects(uncertainDraft, /Vérifiez les brouillons/);
	assert.equal(timers.size, 0);
	respond = () => { throw new Error('private transport details'); };
	const beforePostFailure = requests.length;
	await assert.rejects(createDraft('token', newsletter, post), /Vérifiez les brouillons/);
	assert.equal(requests.length, beforePostFailure + 1, 'An uncertain POST must never be retried automatically');
	const dataUri = 'data:image/png;base64,AAECAwQF';
	const imageNode = { type: 'image2', attrs: { src: dataUri, alt: 'Image locale', fullscreen: false } };
	const illustratedPost = { ...post, body: { type: 'doc', content: [imageNode, imageNode] } };
	respond = request => ({ status: 200, json: request.url.endsWith('/image') ? { url: 'https://images.example.invalid/pixel.png' } : { id: 124 } });
	const beforeImages = requests.length;
	await createDraft('token', newsletter, illustratedPost);
	const imageRequests = requests.slice(beforeImages);
	assert.equal(imageRequests.length, 2, 'An image is uploaded once before creating the draft, even when embedded twice');
	assert.equal(imageRequests[0].url, 'https://choisie.substack.com/api/v1/image');
	assert.equal(imageRequests[0].method, 'POST');
	assert.equal(imageRequests[0].headers['Content-Type'], 'application/x-www-form-urlencoded');
	assert.equal(imageRequests[0].headers.Cookie, 'substack.sid=token');
	assert.equal(new URLSearchParams(imageRequests[0].body).get('image'), dataUri);
	const illustratedBody = JSON.parse(JSON.parse(imageRequests[1].body).draft_body);
	assert.equal(illustratedBody.content.length, 2);
	for (const image of illustratedBody.content) assert.equal(image.attrs.src, 'https://images.example.invalid/pixel.png');
	assert.equal(imageNode.attrs.src, dataUri, 'Preparing the upload must not change the source document');
	const captionedImage = { type: 'captionedImage', content: [imageNode, { type: 'caption', content: [{ type: 'text', text: 'Visible caption' }] }] };
	await createDraft('token', newsletter, { ...post, body: { type: 'doc', content: [captionedImage] } });
	const captionedBody = JSON.parse(JSON.parse(requests.at(-1).body).draft_body);
	assert.deepEqual(captionedBody.content[0], { ...captionedImage, content: [{ ...imageNode, attrs: { ...imageNode.attrs, src: 'https://images.example.invalid/pixel.png' } }, captionedImage.content[1]] });
	assert.equal(captionedImage.content[0].attrs.src, dataUri, 'Uploading a captioned image must preserve the source');
	const beforeInvalidImage = requests.length;
	await assert.rejects(createDraft('token', newsletter, { ...post, body: { type: 'doc', content: [{ type: 'image2', attrs: { src: 'data:text/html;base64,AA==' } }] } }), /image.*invalide/);
	assert.equal(requests.length, beforeInvalidImage, 'Only encoded images may be uploaded');
	for (const response of [{ status: 500 }, { status: 200, json: { url: 'javascript:alert(1)' } }]) {
		respond = request => request.url.endsWith('/image') ? response : { status: 200, json: { id: 125 } };
		const beforeFailedImage = requests.length;
		await assert.rejects(createDraft('token', newsletter, illustratedPost), /image/);
		assert.equal(requests.length, beforeFailedImage + 1, 'A failed image upload must not create a partial draft or retry automatically');
	}

	const sections = [{ id: 7, name: 'Essays', is_live: true }, { id: 8, name: 'Inactive', is_live: false }];
	for (const response of [sections, { sections }, []]) {
		respond = () => ({ status: 200, json: response });
		assert.equal(JSON.stringify(await getSections('token', newsletter)), JSON.stringify(response === sections || response.sections ? [{ id: 7, name: 'Essays' }] : []));
		assert.equal(requests.at(-1).url, 'https://choisie.substack.com/api/v1/publication/sections');
	}
	for (const invalid of [{}, [null], [{ id: '../7', name: 'Unsafe' }]]) {
		respond = () => ({ status: 200, json: invalid });
		await assert.rejects(getSections('token', newsletter), /catégories/);
	}
	respond = () => ({ status: 200, json: { id: 123, draft_section_id: 7 } });
	const beforeSaveSection = requests.length;
	await saveDraftSection('token', newsletter, '123', 7);
	assert.deepEqual(requests.slice(beforeSaveSection).map(request => request.method), ['PUT'], 'Opening a draft saves its category without publishing');
	assert.deepEqual(JSON.parse(requests.at(-1).body), { draft_section_id: 7, section_chosen: true });
	for (const sectionId of [7, null]) {
		respond = request => ({ status: 200, json: request.method === 'PUT' ? { id: 123, draft_section_id: sectionId } : { id: 123, slug: 'published-article', is_published: true } });
		const beforePublish = requests.length;
		assert.equal(await publishDraft('token', newsletter, '123', sectionId), 'https://choisie.substack.com/p/published-article');
		const publicationRequests = requests.slice(beforePublish);
		assert.deepEqual(publicationRequests.map(request => request.method), ['PUT', 'POST', 'GET']);
		assert.deepEqual(JSON.parse(publicationRequests[0].body), { draft_section_id: sectionId, section_chosen: true });
		assert.equal(publicationRequests[1].url, 'https://choisie.substack.com/api/v1/drafts/123/publish');
		assert.deepEqual(JSON.parse(publicationRequests[1].body), { send: true, share_automatically: false });
		assert.equal(publicationRequests[2].url, 'https://choisie.substack.com/api/v1/drafts/123');
	}
	respond = () => ({ status: 200, json: { id: 123, draft_section_id: 99 } });
	const beforeSectionFailure = requests.length;
	await assert.rejects(publishDraft('token', newsletter, '123', 7), /catégorie/);
	assert.equal(requests.length, beforeSectionFailure + 1, 'An unconfirmed category must prevent publication');
	for (const failure of ['network', 'response', 'confirmation']) {
		respond = request => {
			if (request.method === 'PUT') return { status: 200, json: { id: 123, draft_section_id: null } };
			if (request.method === 'POST' && failure === 'network') throw Error('private transport details');
			if (request.method === 'POST' && failure === 'response') return { status: 200, get json() { throw Error('private response'); } };
			return { status: 200, json: { id: 123, slug: 'not-published', is_published: false } };
		};
		const beforePublishFailure = requests.length;
		await assert.rejects(publishDraft('token', newsletter, '123', null), /publication/);
		assert.equal(requests.slice(beforePublishFailure).filter(request => request.method === 'POST').length, 1, 'Never retry an uncertain publication');
	}
	const beforeInvalidPublication = requests.length;
	await assert.rejects(publishDraft('token', newsletter, '../123', null), /Newsletter invalide/);
	await assert.rejects(publishDraft('token', newsletter, '123', -1), /Catégorie invalide\./);
	assert.equal(requests.length, beforeInvalidPublication);
	console.log('Draft publication: saved categories, draft review without publishing, web and email publication, confirmation and no retries pass.');

	const noteBody = { type: 'doc', content: [
		{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Title', marks: [{ type: 'strong' }] }] },
		{ type: 'paragraph', content: [{ type: 'text', text: 'Opening paragraph', marks: [{ type: 'em' }] }] },
		{ type: 'paragraph', content: [{ type: 'text', text: 'A link', marks: [{ type: 'link', attrs: { href: 'https://example.org/' } }] }, { type: 'hardBreak' }, { type: 'text', text: 'Next line' }] },
		{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item' }] }] }] }
	] };
	const originalNote = JSON.stringify(noteBody);
	respond = () => ({ status: 200, json: { id: 456 } });
	assert.equal(await publishNote('token', noteBody), 'https://substack.com/note/c-456');
	const noteRequest = requests.at(-1);
	assert.equal(noteRequest.url, 'https://substack.com/api/v1/comment/feed');
	assert.equal(noteRequest.method, 'POST');
	assert.equal(noteRequest.headers.Cookie, 'substack.sid=token');
	const notePayload = JSON.parse(noteRequest.body);
	assert.deepEqual(notePayload.attachmentIds, []);
	assert.equal(notePayload.replyMinimumRole, 'everyone');
	assert.equal(notePayload.bodyJson.attrs.schemaVersion, 'v1');
	assert.deepEqual(notePayload.bodyJson.content[0], { type: 'paragraph', content: [{ type: 'text', text: 'Title', marks: [{ type: 'bold' }] }] });
	assert.deepEqual(notePayload.bodyJson.content[1], { type: 'paragraph', content: [{ type: 'text', text: 'Opening paragraph', marks: [{ type: 'italic' }] }] });
	assert.deepEqual(notePayload.bodyJson.content[2].content, [{ type: 'text', text: 'A link', marks: [] }, { type: 'text', text: ' (https://example.org/)' }, { type: 'text', text: '\n' }, { type: 'text', text: 'Next line' }]);
	assert.deepEqual(notePayload.bodyJson.content[3], noteBody.content[3]);
	assert.equal(JSON.stringify(noteBody), originalNote, 'Publishing must preserve the source document');
	const linked = (text, href, marks = []) => ({ type: 'text', text, marks: [{ type: 'link', attrs: { href } }, ...marks] });
	const formattedLinks = { type: 'doc', content: [{ type: 'paragraph', content: [
		linked('Bold', 'https://example.org/read?a=1&b=2', [{ type: 'strong' }]), linked(' and italic', 'https://example.org/read?a=1&b=2', [{ type: 'em' }]),
		{ type: 'text', text: ' · ' }, linked('https://example.org/bare', 'https://example.org/bare'),
		{ type: 'text', text: ' · ' }, linked('Email', 'mailto:hello@example.org'), { type: 'text', text: ' · ' }, linked('Section', '#section')
	] }] };
	const originalLinks = JSON.stringify(formattedLinks);
	await publishNote('token', formattedLinks);
	const convertedLinks = JSON.parse(requests.at(-1).body).bodyJson.content[0].content;
	assert.equal(convertedLinks.map(node => node.text).join(''), 'Bold and italic (https://example.org/read?a=1&b=2) · https://example.org/bare · Email (mailto:hello@example.org) · Section (#section)');
	assert.deepEqual(convertedLinks[0].marks, [{ type: 'bold' }]);
	assert.deepEqual(convertedLinks[1].marks, [{ type: 'italic' }]);
	assert.equal(convertedLinks.some(node => node.marks?.some(mark => mark.type === 'link')), false, 'Note hyperlinks become visible URLs, with one URL per formatted label');
	assert.equal(JSON.stringify(formattedLinks), originalLinks, 'Keep the original Markdown-derived links for local content and other destinations');
	await publishNote('token', { type: 'doc', content: [{ type: 'paragraph', content: [linked('example.org', 'https://example.org/'), { type: 'text', text: ' · ' }, linked('example.org', 'https://example.org/read')] }] });
	assert.equal(JSON.parse(requests.at(-1).body).bodyJson.content[0].content.map(node => node.text).join(''), 'example.org · example.org (https://example.org/read)', 'A bare address needs no second copy of itself');
	const paragraph = text => ({ type: 'paragraph', content: [{ type: 'text', text }] });
	const listNote = length => ({ type: 'doc', content: [paragraph('a'.repeat(length)), { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph('b')] }] }] });
	await publishNote('token', listNote(9992));
	const beforeLongNote = requests.length;
	await assert.rejects(publishNote('token', listNote(9993)), /10000 caractères.*9999/);
	assert.equal(requests.length, beforeLongNote, 'A Note over the Substack limit must be rejected before any request');
	const beforeEmptyNote = requests.length;
	await assert.rejects(publishNote('token', { type: 'doc', content: [{ type: 'paragraph' }] }), /aucun texte/);
	await assert.rejects(publishNote('token', { type: 'doc', content: Array.from({ length: 21 }, (_, index) => ({ type: 'image2', attrs: { src: `https://example.org/${index}.png` } })) }), /maximum 20/);
	await assert.rejects(publishNote('token', { type: 'doc', content: [imageNode, { type: 'image2', attrs: { src: 'data:text/html;base64,AA==' } }] }), /image.*invalide/);
	assert.equal(requests.length, beforeEmptyNote, 'Invalid Notes must be rejected before uploads or publication');
	const beforeNoteImages = requests.length;
	respond = request => {
		const payload = JSON.parse(request.body);
		if (request.url.endsWith('/image')) {
			assert.equal(payload.image, dataUri);
			return { status: 200, json: { url: 'https://images.example.invalid/note.png' } };
		}
		if (request.url.endsWith('/comment/attachment')) {
			assert.deepEqual(payload, { type: 'image', url: 'https://images.example.invalid/note.png' });
			return { status: 200, json: { id: 789 } };
		}
		assert.equal(request.url, 'https://substack.com/api/v1/comment/feed');
		assert.deepEqual(payload.attachmentIds, [789]);
		assert.deepEqual(payload.bodyJson.content, [{ type: 'paragraph' }]);
		return { status: 200, json: { id: 457 } };
	};
	assert.equal(await publishNote('token', { type: 'doc', content: [imageNode, imageNode] }), 'https://substack.com/note/c-457');
	assert.equal(requests.length, beforeNoteImages + 3, 'Repeated images must be uploaded and attached once');
	assert.equal(await publishNote('token', { type: 'doc', content: [{ type: 'image2', attrs: { src: dataUri, fullscreen: false } }] }), 'https://substack.com/note/c-457', 'An image-only Note needs neither text nor alt text nor a caption');
	assert.deepEqual(JSON.parse(requests.at(-1).body).bodyJson.content, [{ type: 'paragraph' }]);
	for (const response of [{ status: 500 }, { status: 200, json: { url: 'javascript:alert(1)' } }]) {
		respond = () => response;
		const beforeFailure = requests.length;
		await assert.rejects(publishNote('token', { type: 'doc', content: [imageNode] }), /image.*note n’a pas été publiée/);
		assert.equal(requests.length, beforeFailure + 1, 'Image failures must stop before note publication');
	}
	for (const [response, message] of [
		[{ status: 401 }, /refusée ou expirée/], [{ status: 403 }, /refusé la publication/],
		[{ status: 400 }, /erreur 400.*pas été publiée/], [{ status: 429 }, /trop de demandes/], [{ status: 500 }, /Vérifiez vos Notes/],
		[{ status: 200, json: {} }, /Vérifiez vos Notes/], [{ status: 200, json: { id: '../456' } }, /Vérifiez vos Notes/]
	]) {
		respond = () => response;
		const beforeFailure = requests.length;
		await assert.rejects(publishNote('token', noteBody), message);
		assert.equal(requests.length, beforeFailure + 1, 'Note publication must never retry automatically');
	}
	respond = () => { throw Error('Private transport details'); };
	await assert.rejects(publishNote('token', noteBody), /Vérifiez vos Notes/);
	respond = () => new Promise(() => {});
	const noteTimeout = publishNote('token', noteBody);
	assert.equal(timers.size, 1);
	[...timers.values()][0]();
	await assert.rejects(noteTimeout, /Vérifiez vos Notes/);
	assert.equal(timers.size, 0);
	console.log('Substack Notes: text formatting, images, validation, publication errors and no automatic retries pass.');

	const progress = [];
	respond = () => ({ status: 200, json: { additional_post_languages_enabled: false } });
	const beforeDisabled = requests.length;
	assert.equal(await activateDraftLanguages('token', newsletter, '123', language => progress.push(language)), false);
	assert.deepEqual(requests.slice(beforeDisabled).map(request => request.method), ['GET']);
	let editions = [{ language: 'en', draft_body: JSON.stringify(post.body) }];
	let sourceLanguage = 'fr';
	let persistEdition = true;
	let translationStatus = 200;
	const translated = request => {
		if (request.url.endsWith('/publication_settings')) return { status: 200, json: { additional_post_languages_enabled: true, auto_translate_enabled: true } };
		if (request.url.endsWith('/detect-language')) return { status: 200, json: { language: sourceLanguage } };
		if (request.method === 'GET' && request.url.endsWith('/drafts/123')) return { status: 200, json: { id: 123, language: null, post_translations: editions.slice() } };
		assert.equal(request.method, 'POST');
		assert.match(request.url, /\/drafts\/123\/translations\/(en|es|de|it|pt|fr)$/);
		assert.deepEqual(JSON.parse(request.body), { sourceLanguage });
		const edition = { language: request.url.split('/').at(-1), draft_body: JSON.stringify(post.body) };
		if (persistEdition && translationStatus === 200) editions.push(edition);
		return { status: translationStatus, json: edition };
	};
	respond = translated;
	const beforeLanguages = requests.length;
	assert.equal(await activateDraftLanguages('token', newsletter, '123', language => progress.push(language)), true);
	assert.deepEqual(progress, ['es', 'de', 'it', 'pt']);
	assert.deepEqual(requests.slice(beforeLanguages).filter(request => request.method === 'POST').map(request => request.url.split('/').at(-1)), progress);
	assert.equal(requests.at(-1).method, 'GET', 'Language editions must be read back before reporting success');
	assert.equal(requests.at(-1).url, 'https://choisie.substack.com/api/v1/drafts/123');
	editions = [];
	sourceLanguage = 'en';
	progress.length = 0;
	await activateDraftLanguages('token', newsletter, '123', language => progress.push(language));
	assert.deepEqual(progress, ['es', 'de', 'it', 'pt', 'fr']);
	editions = [];
	progress.length = 0;
	await activateDraftLanguages('token', newsletter, '123', language => progress.push(language), ['en', 'de', 'it']);
	assert.deepEqual(progress, ['de', 'it'], 'Only selected languages other than the original must be added');
	for (const defaultLanguage of ['en', 'es', 'de', 'it', 'pt', 'fr']) {
		editions = [];
		progress.length = 0;
		await activateDraftLanguages('token', newsletter, '123', language => progress.push(language), ['en', 'es', 'de', 'it', 'pt', 'fr'], defaultLanguage);
		assert.deepEqual(progress, ['es', 'de', 'it', 'pt', 'fr'].filter(language => language !== defaultLanguage), 'Every default language must be excluded from additional editions');
	}
	const beforeUnchecked = requests.length;
	assert.equal(await activateDraftLanguages('token', newsletter, '123', () => assert.fail('No language selected'), []), false);
	assert.equal(await activateDraftLanguages('token', newsletter, '123', () => assert.fail('Only the default language remains selected'), ['de'], 'de'), false);
	assert.equal(requests.length, beforeUnchecked, 'Unchecking every language must disable all translation requests');
	editions = [];
	persistEdition = false;
	await assert.rejects(activateDraftLanguages('token', newsletter, '123', () => {}), /brouillon est créé/);
	persistEdition = true;
	translationStatus = 500;
	const beforeTranslationFailure = requests.length;
	await assert.rejects(activateDraftLanguages('token', newsletter, '123', () => {}), /Substack/);
	assert.equal(requests.slice(beforeTranslationFailure).filter(request => request.method === 'POST').length, 1, 'Failed language requests must not be retried or create another draft');
	translationStatus = 200;
	editions = [{ language: 'es', draft_body: null }];
	const beforeIncomplete = requests.length;
	await assert.rejects(activateDraftLanguages('token', newsletter, '123', () => {}), /brouillon est créé/);
	assert.equal(requests.slice(beforeIncomplete).some(request => request.method === 'POST'), false, 'Existing incomplete editions must not be overwritten');
	editions = [];
	let notifyTranslation;
	const translationStarted = new Promise(resolve => { notifyTranslation = resolve; });
	respond = request => request.method === 'POST' ? (notifyTranslation(), new Promise(() => {})) : translated(request);
	const translationTimeout = activateDraftLanguages('token', newsletter, '123', () => {});
	await translationStarted;
	assert.equal(timers.size, 1);
	[...timers.values()][0]();
	await assert.rejects(translationTimeout, /Vérifiez les brouillons/);
	assert.equal(timers.size, 0);
	const beforeInvalidDraft = requests.length;
	await assert.rejects(activateDraftLanguages('token', newsletter, '../123', () => {}), /invalide/);
	assert.equal(requests.length, beforeInvalidDraft);
	console.log('Draft languages: selected editions, default-language exclusion, read-back confirmation, failures and deadlines pass.');

	const plugin = new moduleForCheck.exports.default();
	await plugin.onload();
	assert.equal(plugin.tab.icon, 'to-substack');
	assert.equal(plugin.account, null);
	assert.equal(plugin.settings.translationLanguages.join(','), 'en,es,de,it,pt,fr');
	assert.equal(plugin.settings.defaultLanguage, 'fr');
	assert.equal(plugin.settings.removeTrailingTags, false);
	const languageSettings = plugin.tab.getSettingDefinitions()[2].items;
	assert.equal(languageSettings[0].control.type, 'dropdown');
	assert.equal(languageSettings[0].control.key, 'defaultLanguage');
	assert.equal(Object.keys(languageSettings[0].control.options).join(','), 'en,es,de,it,pt,fr');
	assert.equal(languageSettings.slice(1).map(item => item.name).join(','), 'Anglais,Espagnol,Allemand,Italien,Portugais');
	await plugin.tab.setControlValue('sessionSecretId', 'session-importee');
	secrets.set('session-importee', 'fixture-session');
	respond = () => ({ status: 200, json: profile });
	await plugin.connect(false);
	assert.equal(plugin.account.newsletters.length, 2);
	assert.equal(plugin.tab.getSettingDefinitions()[1].items.length, 2);
	assert.equal(Object.keys(plugin.saved).join(','), 'sessionSecretId,defaultLanguage,translationLanguages,removeTrailingTags,mastodonServer,mastodonSecretId');
	assert.equal(JSON.stringify(plugin.saved).includes('fixture-session'), false);
	const connectedAccount = plugin.account;
	await plugin.tab.setControlValue('removeTrailingTags', true);
	assert.equal(plugin.saved.removeTrailingTags, true);
	assert.equal(plugin.account, connectedAccount, 'Export preferences must preserve the connection');
	await plugin.tab.setControlValue('defaultLanguage', 'de');
	assert.equal(plugin.saved.defaultLanguage, 'de');
	assert.equal(plugin.account, connectedAccount, 'Choosing the default language must keep the account connected');
	assert.equal(plugin.tab.getSettingDefinitions()[2].items.slice(1).map(item => item.name).join(','), 'Anglais,Espagnol,Italien,Portugais,Français');
	assert.equal(plugin.saved.translationLanguages.join(','), 'en,es,de,it,pt,fr', 'Changing the default must preserve existing language choices');
	await plugin.tab.setControlValue('translationLanguages', ['de', 'it']);
	assert.equal(plugin.account, connectedAccount, 'Choosing languages must keep the account connected');
	assert.equal(plugin.saved.translationLanguages.join(','), 'de,it');
	assert.equal(plugin.saved.sessionSecretId, 'session-importee');
	await plugin.disconnect();
	assert.equal(plugin.account, null);
	assert.equal(plugin.settings.sessionSecretId, '');
	assert.equal(plugin.saved.sessionSecretId, '');
	assert.equal(plugin.saved.translationLanguages.join(','), 'de,it', 'Disconnecting must preserve language preferences');
	assert.equal(plugin.saved.defaultLanguage, 'de');
	assert.equal(secrets.get('session-importee'), 'fixture-session', 'Imported shared secrets belong to the user');
	assert.equal(plugin.saved.removeTrailingTags, true, 'Disconnecting must preserve export preferences');
	for (const [stored, expected] of [[true, true], [false, false], ['true', false]]) {
		const reloaded = new moduleForCheck.exports.default();
		reloaded.saved = { removeTrailingTags: stored };
		await reloaded.onload();
		assert.equal(reloaded.settings.removeTrailingTags, expected);
	}
	for (const [savedPreferences, expected, expectedDefault] of [
		[{ sessionSecretId: '' }, 'en,es,de,it,pt,fr', 'fr'],
		[{ defaultLanguage: 'it', translationLanguages: ['it', 'de', 'it', 'unknown', null] }, 'de,it', 'it'],
		[{ defaultLanguage: 'invalid', translationLanguages: [] }, '', 'fr'],
		[{ defaultLanguage: null, translationLanguages: 'de' }, 'en,es,de,it,pt,fr', 'fr']
	]) {
		const reloaded = new moduleForCheck.exports.default();
		reloaded.saved = savedPreferences;
		await reloaded.onload();
		assert.equal(reloaded.settings.translationLanguages.join(','), expected);
		assert.equal(reloaded.settings.defaultLanguage, expectedDefault);
	}

	await plugin.tab.setControlValue('sessionSecretId', 'session-importee');
	let finish;
	respond = () => new Promise(resolve => { finish = resolve; });
	const connecting = plugin.connect(false);
	assert.equal(plugin.busy, true);
	const before = requests.length;
	let reusedConnectionFinished = false;
	const reusedConnection = plugin.connect(false).then(() => { reusedConnectionFinished = true; });
	await Promise.resolve();
	assert.equal(requests.length, before, 'Concurrent clicks must not duplicate requests');
	assert.equal(reusedConnectionFinished, false, 'A caller reusing a connection must wait for the account');
	plugin.cleanup();
	finish({ status: 200, json: profile });
	await Promise.all([connecting, reusedConnection]);
	assert.equal(plugin.account, null, 'An unloaded plugin must ignore a late profile response');
	assert.equal(plugin.busy, false);
	respond = () => ({ status: 401 });
	await plugin.connect(false);
	assert.equal(plugin.account, null);
	assert.match(plugin.error, /refusée ou expirée/);
	assert.equal(plugin.busy, false);
	assert.equal(secrets.get('session-importee'), 'fixture-session');
	for (const [selectedLanguage, heading] of [['en', 'Substack account'], ['fr-CA', 'Compte Substack'], ['de', 'Substack account']]) {
		language = selectedLanguage;
		const localizedPlugin = new moduleForCheck.exports.default();
		await localizedPlugin.onload();
		assert.equal(localizedPlugin.tab.getSettingDefinitions()[0].heading, heading);
		assert.equal(localizedPlugin.settings.defaultLanguage, selectedLanguage === 'fr-CA' ? 'fr' : selectedLanguage);
		await localizedPlugin.tab.setControlValue('sessionSecretId', 'session-importee');
		await localizedPlugin.connect(false);
		assert.match(localizedPlugin.error, selectedLanguage === 'fr-CA' ? /refusée ou expirée/ : /Session rejected or expired/);
	}
	console.log('Substack: session validation, profile parsing, HTTP errors, native settings, secret references, cancelled requests and app-language selection pass.');
	await require('./check-mastodon.cjs');
})();
