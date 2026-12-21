import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { format } from 'util';
import { setupErrorHandlers } from '../../api/errorHandlers';
import { HttpError, newCorrelationId } from '../errors';

const UUID_V4_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;
const UUID_V4_EXACT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const INTERNAL_SECRET = 'INTERNAL_SENTINEL_DO_NOT_EXPOSE_9876';

function buildTestApp(
  httpError = new HttpError(422, 'Validation failed for sample field'),
) {
  const app = express();
  app.use(express.json());

  app.get(
    '/__test/http-error',
    (_req: Request, _res: Response, next: NextFunction) => {
      next(httpError);
    },
  );

  app.get(
    '/__test/unexpected-error',
    (_req: Request, _res: Response, next: NextFunction) => {
      next(new Error(INTERNAL_SECRET));
    },
  );

  setupErrorHandlers(app);
  return app;
}

function formatLogCalls(calls: unknown[][]): string {
  return calls.map((args) => format(...args)).join('\n');
}

describe('src/utils/errors', () => {
  it('HttpError preserves inheritance, name, status, and message', () => {
    const err = new HttpError(409, 'Conflict on sample resource');

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.name).toBe('HttpError');
    expect(err.status).toBe(409);
    expect(err.message).toBe('Conflict on sample resource');
  });

  it('newCorrelationId generates unique UUID v4 values', () => {
    const sampleSize = 100;
    const ids = Array.from({ length: sampleSize }, () => newCorrelationId());

    for (const id of ids) {
      expect(id).toMatch(UUID_V4_EXACT_RE);
    }
    expect(new Set(ids).size).toBe(sampleSize);
  });
});

describe('setupErrorHandlers (handler used by createApp)', () => {
  let consoleErrorSpy: jest.SpyInstance;

  beforeEach(() => {
    consoleErrorSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it.each([
    [400, 'Bad request payload'],
    [404, 'Sample resource not found'],
    [422, 'Validation failed for sample field'],
  ])(
    'returns status %i and own message for HttpError',
    async (status, message) => {
      const app = buildTestApp(new HttpError(status, message));

      const res = await request(app).get('/__test/http-error');

      expect(res.status).toBe(status);
      expect(res.body).toEqual({
        error: message,
        code: 'invalid_request',
      });
    },
  );

  it('masks internal message for non-HttpError failures', async () => {
    const app = buildTestApp();

    const res = await request(app).get('/__test/unexpected-error');

    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Internal server error');
    expect(res.body.code).toBe('internal_error');
    expect(JSON.stringify(res.body)).not.toContain(INTERNAL_SECRET);
  });

  it('generates unique correlation IDs present in both response and log line', async () => {
    const app = buildTestApp();

    consoleErrorSpy.mockClear();
    const firstRes = await request(app).get('/__test/unexpected-error');
    const firstLog = formatLogCalls(consoleErrorSpy.mock.calls);

    consoleErrorSpy.mockClear();
    const secondRes = await request(app).get('/__test/unexpected-error');
    const secondLog = formatLogCalls(consoleErrorSpy.mock.calls);

    expect(firstRes.status).toBe(500);
    expect(secondRes.status).toBe(500);

    const firstId: string = firstRes.body.correlationId;
    const secondId: string = secondRes.body.correlationId;

    expect(firstId).toMatch(UUID_V4_RE);
    expect(secondId).toMatch(UUID_V4_RE);
    expect(firstId).not.toBe(secondId);

    expect(firstLog).toContain(firstId);
    expect(secondLog).toContain(secondId);
  });
});
