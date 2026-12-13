import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import {afterEach} from 'vitest';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

export async function tempDir(): Promise<string> {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'mini-agent-'));
	cleanups.push(() => rm(dir, {recursive: true, force: true}));
	return realpath(dir);
}

/** Keep Git tests independent of the contributor's identity and signing setup. */
export function initRepo(root: string) {
	const git = (...args: string[]) =>
		execFileSync(
			'git',
			[
				'-c',
				'core.autocrlf=false',
				'-c',
				'user.name=Test',
				'-c',
				'user.email=test@example.com',
				'-c',
				'commit.gpgSign=false',
				...args,
			],
			{cwd: root, stdio: 'pipe'},
		);
	git('init', '-q');
	return git;
}

export async function writeSkill(
	root: string,
	folder: string,
	frontmatter: string,
	body = '# Body\n\nDo the thing.',
): Promise<string> {
	const dir = path.join(root, folder);
	await mkdir(dir, {recursive: true});
	const file = path.join(dir, 'SKILL.md');
	await writeFile(file, `---\n${frontmatter}\n---\n\n${body}\n`);
	return file;
}

type Block =
	| {type: 'thinking'; thinking: string}
	| {type: 'text'; text: string}
	| {type: 'tool_use'; name: string; input: unknown};
export type Turn =
	| {content: Block[]; stop_reason: Anthropic.StopReason}
	| {emptyStream: true}
	| {status: number; message: string};

export function read(file_path: string): Turn {
	return {
		content: [{type: 'tool_use', name: 'read_file', input: {file_path}}],
		stop_reason: 'tool_use',
	};
}

export function reply(text: string): Turn {
	return {content: [{type: 'text', text}], stop_reason: 'end_turn'};
}

/**
 * A local stand-in for the Messages API. It answers each request with the next
 * scripted turn, streamed as server-sent events in the API's format, and records
 * every request body. The real SDK client talks to it.
 */
export async function fakeClaude(turns: Turn[]) {
	const requests: Anthropic.MessageCreateParams[] = [];
	let ids = 0;
	const server = http.createServer(async (req, res) => {
		let body = '';
		for await (const chunk of req) body += chunk;
		requests.push(JSON.parse(body));
		const turn = turns.shift();
		if (!turn || 'status' in turn) {
			res.writeHead(turn?.status ?? 500, {
				'content-type': 'application/json',
			});
			const message = turn?.message ?? 'no scripted turn left';
			res.end(
				JSON.stringify({
					type: 'error',
					error: {type: 'invalid_request_error', message},
				}),
			);
			return;
		}

		res.writeHead(200, {'content-type': 'text/event-stream'});
		if ('emptyStream' in turn) {
			res.end();
			return;
		}
		const send = (type: string, data: object) =>
			res.write(
				`event: ${type}\ndata: ${JSON.stringify({type, ...data})}\n\n`,
			);
		send('message_start', {
			message: {
				id: `msg_${++ids}`,
				type: 'message',
				role: 'assistant',
				model: 'claude-sonnet-5-5',
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: {input_tokens: 100, output_tokens: 1},
			},
		});
		turn.content.forEach((block, index) => {
			if (block.type === 'thinking') {
				send('content_block_start', {
					index,
					content_block: {
						type: 'thinking',
						thinking: '',
						signature: '',
					},
				});
				send('content_block_delta', {
					index,
					delta: {type: 'thinking_delta', thinking: block.thinking},
				});
				send('content_block_delta', {
					index,
					delta: {type: 'signature_delta', signature: 'sig'},
				});
			} else if (block.type === 'text') {
				send('content_block_start', {
					index,
					content_block: {type: 'text', text: ''},
				});
				for (const piece of block.text.match(/[\s\S]{1,10}/g) ?? []) {
					send('content_block_delta', {
						index,
						delta: {type: 'text_delta', text: piece},
					});
				}
			} else {
				send('content_block_start', {
					index,
					content_block: {
						type: 'tool_use',
						id: `toolu_${++ids}`,
						name: block.name,
						input: {},
					},
				});
				send('content_block_delta', {
					index,
					delta: {
						type: 'input_json_delta',
						partial_json: JSON.stringify(block.input),
					},
				});
			}
			send('content_block_stop', {index});
		});
		send('message_delta', {
			delta: {stop_reason: turn.stop_reason, stop_sequence: null},
			usage: {output_tokens: 20},
		});
		send('message_stop', {});
		res.end();
	});

	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	cleanups.push(() => new Promise(resolve => server.close(resolve)));
	const {port} = server.address() as AddressInfo;
	const client = new Anthropic({
		apiKey: 'test-key',
		baseURL: `http://127.0.0.1:${port}`,
		maxRetries: 0,
	});
	return {client, requests};
}

/** Everything the model was shown in a request, as one string. */
export function seen(request: Anthropic.MessageCreateParams): string {
	return JSON.stringify([request.system, request.messages]);
}
