'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const { createImdbRatings } = require('../imdb_ratings');

const cards = [{ id: 'tt1', type: 'series', rating: 8.2 }, { id: 'tt2', type: 'movie', rating: 6.1 }];

function setup(answers) {
    const db = openDb(':memory:', ':memory:');
    const asked = [];
    let time = 1000;
    const ratings = createImdbRatings({
        raw: db.raw, now: () => time,
        fetchJson: async (url) => {
            asked.push(url.split('/meta/')[1]);
            const a = answers[url.match(/tt\d+/)[0]];
            if (a === 'down') throw new Error('down');
            return { meta: { imdbRating: a } };
        },
    });
    return { ratings, asked, later: (ms) => { time += ms; } };
}

test('cards take the IMDb score, keep their own when there is none, and are asked once', async () => {
    const { ratings, asked } = setup({ tt1: '8.5', tt2: '' });
    const out = await ratings.apply(cards);
    assert.deepEqual(out.map((c) => [c.rating, c.ratingSource]), [[8.5, 'imdb'], [6.1, undefined]]);
    assert.equal(cards[0].rating, 8.2);
    await ratings.apply(cards);
    assert.deepEqual(asked, ['series/tt1.json', 'movie/tt2.json']);
});

test('an outage saves nothing; a missing score is retried after a day', async () => {
    const answers = { tt1: 'down', tt2: '' };
    const { ratings, asked, later } = setup(answers);
    assert.equal((await ratings.apply(cards))[0].rating, 8.2);
    answers.tt1 = '8.5';
    assert.equal((await ratings.apply(cards))[0].rating, 8.5);
    later(25 * 60 * 60 * 1000);
    answers.tt2 = '7';
    await ratings.apply(cards); // asks again behind the page
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await ratings.apply(cards))[1].rating, 7);
    assert.equal(asked.filter((u) => u.includes('tt1')).length, 2);
});

test('a slow lookup does not hold the page', async () => {
    const db = openDb(':memory:', ':memory:');
    const ratings = createImdbRatings({ raw: db.raw, fetchJson: () => new Promise(() => null), waitMs: 20 });
    assert.equal((await ratings.apply(cards))[0].rating, 8.2);
});
