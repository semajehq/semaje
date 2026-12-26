// Gate tests for the Whisper↔LLM routing. Pure, deterministic, free.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  needsLlm, formatTimestamp, renderPlainTranscript,
  buildTranscriptContext, speakerCount, TIMING_TASKS, wantsSpeakers,
} from '../src/index.ts'

const stt = {
  text: 'hello world this is a test',
  language: 'en',
  segments: [
    { start: 0.0, end: 2.5, text: 'hello world' },
    { start: 2.5, end: 6.0, text: 'this is a test' },
  ],
}

test('plain transcription does NOT call the LLM', () => {
  assert.equal(needsLlm('transcription', {}), false)
  assert.equal(needsLlm('transcription', { timestamps: true }), false)
})

test('speaker labels come from the voices, never from an LLM reading the text; polish does call it', () => {
  assert.equal(needsLlm('transcription', { speakerLabels: true }), false)
  assert.equal(needsLlm('transcription', { polish: true }), true)
})

test('every non-transcription task calls the LLM', () => {
  for (const t of ['summary', 'sentiment', 'chapters', 'translation', 'subtitles',
    'captions', 'diarization', 'meeting', 'medical', 'legal', 'lyrics', 'voicemail',
    'multilingual', 'interview']) {
    assert.equal(needsLlm(t, {}), true, `${t} should need the LLM`)
  }
})

test('formatTimestamp renders HH:MM:SS.mmm', () => {
  assert.equal(formatTimestamp(0), '00:00:00.000')
  assert.equal(formatTimestamp(2.5), '00:00:02.500')
  assert.equal(formatTimestamp(3661.234), '01:01:01.234')
  assert.equal(formatTimestamp(-5), '00:00:00.000')
})

test('renderPlainTranscript returns raw text without timestamps option', () => {
  assert.equal(renderPlainTranscript(stt, {}), 'hello world this is a test')
})

test('renderPlainTranscript injects [mm:ss] when timestamps enabled', () => {
  const out = renderPlainTranscript(stt, { timestamps: true })
  assert.equal(out, '[00:00] hello world\n[00:02] this is a test')
})

test('renderPlainTranscript handles no speech', () => {
  assert.equal(renderPlainTranscript({ text: '', segments: [] }, {}), '[No speech detected]')
})

test('buildTranscriptContext uses plain text for non-timing tasks', () => {
  const ctx = buildTranscriptContext('summary', stt)
  assert.match(ctx, /detected language: en/)
  assert.match(ctx, /TRANSCRIPT:\nhello world this is a test/)
  assert.doesNotMatch(ctx, /-->/)
})

test('buildTranscriptContext includes segment timestamps for timing tasks', () => {
  assert.ok(TIMING_TASKS.has('subtitles'))
  const ctx = buildTranscriptContext('subtitles', stt)
  assert.match(ctx, /\[00:00:00\.000 --> 00:00:02\.500\] hello world/)
  assert.match(ctx, /\[00:00:02\.500 --> 00:00:06\.000\] this is a test/)
})

const talk = {
  text: 'How are you? Fine. And you?', language: 'en',
  segments: [
    { start: 0, end: 2, text: 'How are you?', speaker: 'Speaker 1' },
    { start: 62, end: 63, text: 'Fine.', speaker: 'Speaker 2' },
    { start: 63, end: 65, text: 'And you?', speaker: 'Speaker 2' },
  ],
}

test('labelled segments render one paragraph per turn, and only when labels are wanted', () => {
  assert.equal(renderPlainTranscript(talk, { speakerLabels: true }), 'Speaker 1: How are you?\nSpeaker 2: Fine. And you?')
  assert.equal(renderPlainTranscript(talk, { speakerLabels: true, timestamps: true }),
    '[00:00] Speaker 1: How are you?\n[01:02] Speaker 2: Fine. And you?')
  assert.equal(renderPlainTranscript(talk, {}), talk.text)
})

test('without detected speakers the text is plain: nobody is invented', () => {
  assert.equal(renderPlainTranscript(stt, { speakerLabels: true }), stt.text)
  assert.doesNotMatch(buildTranscriptContext('summary', stt), /Speaker/)
})

test('LLM tasks are told who spoke', () => {
  assert.match(buildTranscriptContext('meeting', talk), /detected from the voices[^]*TRANSCRIPT:\nSpeaker 1: How are you\?\nSpeaker 2: Fine\. And you\?/)
  assert.match(buildTranscriptContext('interview', talk), /\[00:01:02\.000 --> 00:01:03\.000\] Speaker 2: Fine\./)
})

test('speakerCount accepts 1-20 and ignores anything else', () => {
  assert.equal(speakerCount({ speakerCount: 3 }), 3)
  assert.equal(speakerCount({ speakerCount: '2' }), 2)
  for (const bad of [0, 21, 1.5, 'many', null, undefined]) assert.equal(speakerCount({ speakerCount: bad }), undefined)
  assert.equal(wantsSpeakers('transcription', { speakerLabels: true }), true)
  assert.equal(wantsSpeakers('diarization'), true)
  assert.equal(wantsSpeakers('summary', {}), false)
})
