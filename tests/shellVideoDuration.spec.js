// Copyright (C) 2017-2026 HomeBot Cinema
/* global describe, it, expect, beforeEach, afterEach */

const EventEmitter = require('eventemitter3');
const ShellVideo = require('../src/common/ShellVideo');

describe('ShellVideo duration stability', () => {
    let prevWindow;
    beforeEach(() => {
        prevWindow = global.window;
        global.window = { document: { getElementsByTagName: () => [] } };
    });
    afterEach(() => {
        if (prevWindow === undefined) delete global.window;
        else global.window = prevWindow;
    });

    function createHarness() {
        const ipc = new EventEmitter();
        ipc.send = () => undefined;
        const v = new ShellVideo({ shellTransport: ipc });
        const durations = [];
        v.on('propValue', (name, val) => { if (name === 'duration') durations.push(val); });
        v.on('propChanged', (name, val) => { if (name === 'duration') durations.push(val); });
        v.dispatch({ type: 'observeProp', propName: 'duration' });
        return { ipc, v, durations };
    }

    it('keeps duration valid when mpv refines VOD length upward by 1 second', () => {
        const { ipc, durations } = createHarness();
        ipc.emit('mpv-prop-change', { name: 'duration', data: 3600.2 });
        ipc.emit('mpv-prop-change', { name: 'duration', data: 3601.1 });
        ipc.emit('mpv-prop-change', { name: 'duration', data: 3601.1 });
        expect(durations).toEqual([null, 3600200, 3601100]);
    });

    it('supports short clips under 30 seconds and resets cleanly on unload', () => {
        const { ipc, v, durations } = createHarness();
        ipc.emit('mpv-prop-change', { name: 'duration', data: 12.5 });
        expect(durations[durations.length - 1]).toBe(12500);
        v.dispatch({ type: 'command', commandName: 'unload' });
        expect(durations[durations.length - 1]).toBeNull();
    });

    it('suppresses duration only on sustained monotonic live-stream growth', () => {
        const { ipc, durations } = createHarness();
        [100, 105, 110, 115, 120, 125, 130].forEach((d) => {
            ipc.emit('mpv-prop-change', { name: 'duration', data: d });
        });
        expect(durations[durations.length - 1]).toBeNull();
    });
});
