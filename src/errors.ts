// Errors as a person should read them, not as the SDK raises them.

import * as ClaudeError from '@anthropic-ai/sdk/core/error';

export function explain(error: unknown): string {
	if (error instanceof ClaudeError.CredentialsError) {
		return 'No Claude credentials found. Set ANTHROPIC_API_KEY, or run `ant auth login`.';
	}
	if (error instanceof ClaudeError.AuthenticationError) {
		return 'Claude rejected the credentials. Check ANTHROPIC_API_KEY.';
	}
	if (error instanceof ClaudeError.RateLimitError) {
		return 'The Claude API is rate limiting these requests. Try again in a moment.';
	}
	if (error instanceof ClaudeError.APIConnectionError) {
		return 'Could not reach the Claude API. Check your connection.';
	}
	if (error instanceof ClaudeError.APIError) {
		return `Claude API error ${error.status ?? ''}: ${error.apiMessage ?? error.message}`;
	}
	return error instanceof Error ? error.message : String(error);
}
