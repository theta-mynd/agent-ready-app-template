import { type Timestamp, timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import {
	type OrchestrationRun as ProtoOrchestrationRun,
	OrchestrationStatus as ProtoOrchestrationStatus
} from '#lib/gen/orchestration/v1/orchestration_pb.js';
import type { Todo } from '#lib/gen/todo/v1/todo_pb.js';
import { getServerConfig, type ServerConfig } from '../env.js';
import {
	API_TIMEOUT_ERROR_MESSAGE,
	API_UNAVAILABLE_ERROR_MESSAGE,
	type ApiCaller,
	type ApiCallOptions,
	ApiUnavailableError,
	createApiClients,
	resolveRemainingTimeoutMs,
	type StandardTodoItem
} from './api-client.js';

export type OrchestrationStatusName =
	'unspecified' | 'running' | 'completed' | 'compensating' | 'rejected' | 'failed';

export interface OrchestrationRunSummary {
	tenantId: string;
	requestId: string;
	operation: string;
	status: OrchestrationStatusName;
	errorCode: string;
	errorMessage: string;
	errorReason: string;
	createdAt: string;
	updatedAt: string;
}

function formatTimestamp(ts: Timestamp | undefined): string {
	if (!ts) return '';
	return timestampDate(ts).toISOString();
}

function formatStatus(status: ProtoOrchestrationStatus): OrchestrationStatusName {
	switch (status) {
		case ProtoOrchestrationStatus.RUNNING:
			return 'running';
		case ProtoOrchestrationStatus.COMPLETED:
			return 'completed';
		case ProtoOrchestrationStatus.COMPENSATING:
			return 'compensating';
		case ProtoOrchestrationStatus.REJECTED:
			return 'rejected';
		case ProtoOrchestrationStatus.FAILED:
			return 'failed';
		default:
			return 'unspecified';
	}
}

function mapRun(run: ProtoOrchestrationRun): OrchestrationRunSummary {
	return {
		tenantId: run.tenantId,
		requestId: run.requestId,
		operation: run.operation,
		status: formatStatus(run.status),
		errorCode: run.errorCode,
		errorMessage: run.errorMessage,
		errorReason: run.errorReason,
		createdAt: formatTimestamp(run.createdAt),
		updatedAt: formatTimestamp(run.updatedAt)
	};
}

function mapTodo(todo: Todo): StandardTodoItem {
	return {
		id: todo.id,
		tenantId: todo.tenantId,
		createdByUserId: todo.createdByUserId,
		title: todo.title,
		completed: todo.completed,
		createdAt: formatTimestamp(todo.createdAt),
		updatedAt: formatTimestamp(todo.updatedAt)
	};
}

async function runCall<T>(call: () => Promise<T>): Promise<T> {
	try {
		return await call();
	} catch (err) {
		if (err instanceof ConnectError) {
			if (err.code === Code.DeadlineExceeded) {
				throw new ApiUnavailableError(API_TIMEOUT_ERROR_MESSAGE, { cause: err });
			}
			if (err.code === Code.Unavailable) {
				throw new ApiUnavailableError(API_UNAVAILABLE_ERROR_MESSAGE, { cause: err });
			}
		}
		throw err;
	}
}

function buildCallOptions(timeoutMs: number, options?: ApiCallOptions) {
	return {
		timeoutMs,
		...(options?.signal ? { signal: options.signal } : {})
	};
}

export async function getApiOrchestration(
	caller: ApiCaller,
	tenantId: string,
	requestId: string,
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<OrchestrationRunSummary> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { orchestration } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runCall(() =>
		orchestration.getOrchestration({ tenantId, requestId }, buildCallOptions(timeoutMs, options))
	);
	if (!response.run) {
		throw new ApiUnavailableError('API did not return the orchestration run.');
	}
	return mapRun(response.run);
}

export async function createApiTodoBatch(
	caller: ApiCaller,
	tenantId: string,
	requestId: string,
	titles: string[],
	config: ServerConfig = getServerConfig(),
	options?: ApiCallOptions
): Promise<{ requestId: string; todos: StandardTodoItem[] }> {
	const timeoutMs = resolveRemainingTimeoutMs(options);
	const { orchestration } = createApiClients(caller, tenantId, config, {
		timeoutMs,
		fetch: options?.fetch
	});
	const response = await runCall(() =>
		orchestration.createTodoBatch(
			{ tenantId, requestId, titles },
			buildCallOptions(timeoutMs, options)
		)
	);
	return {
		requestId: response.requestId,
		todos: response.todos.map(mapTodo)
	};
}
