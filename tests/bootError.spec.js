// Copyright (C) 2017-2026 HomeBot Cinema

const { classifyBootError, SIGN_IN, UNREACHABLE } = require('../src/common/bootError');
const strings = require('../src/common/homebotStrings');

const httpError = (status) => Object.assign(new Error('failed'), { status });
const answers = (res) => jest.fn(async () => res);

describe('classifyBootError', () => {
    it('asks for a new sign-in on 401, without probing', async () => {
        const probe = jest.fn();
        expect(await classifyBootError(httpError(401), probe)).toBe(SIGN_IN);
        expect(probe).not.toHaveBeenCalled();
    });

    it('treats other HTTP errors as the server not being usable', async () => {
        for (const status of [403, 500, 502, 503]) {
            expect(await classifyBootError(httpError(status), jest.fn())).toBe(UNREACHABLE);
        }
    });

    it('spots a sign-in redirect hidden behind a network error, without following it', async () => {
        const probe = answers({ type: 'opaqueredirect', status: 0 });
        expect(await classifyBootError(new TypeError('Failed to fetch'), probe)).toBe(SIGN_IN);
        expect(probe).toHaveBeenCalledTimes(1);
        expect(probe.mock.calls[0]).toEqual(['/api/me', expect.objectContaining({ redirect: 'manual', cache: 'no-store' })]);
    });

    it('asks for a new sign-in when the probe itself is unauthorized', async () => {
        expect(await classifyBootError(new TypeError('x'), answers({ type: 'basic', status: 401 }))).toBe(SIGN_IN);
    });

    it('says unreachable when the probe fails too', async () => {
        const probe = jest.fn(async () => { throw new TypeError('Failed to fetch'); });
        expect(await classifyBootError(new TypeError('Failed to fetch'), probe)).toBe(UNREACHABLE);
    });

    it('says unreachable for an unexpected answer', async () => {
        expect(await classifyBootError(new TypeError('me is null'), answers({ type: 'basic', status: 200 }))).toBe(UNREACHABLE);
    });
});

describe('boot error wording', () => {
    it('has every string the screen uses', () => {
        for (const key of ['SIGN_IN_AGAIN_TITLE', 'SIGN_IN_AGAIN_TEXT', 'SIGN_IN_AGAIN_BUTTON', 'UNREACHABLE_TITLE', 'UNREACHABLE_TEXT', 'RETRY']) {
            expect(strings[`HOMEBOT_${key}`]).toEqual(expect.any(String));
        }
    });
});
