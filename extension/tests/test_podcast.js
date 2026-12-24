// Single-dispatch, dialogue, identity and word alignment regression tests.
const assert = require('node:assert/strict');
const {UtteranceAssembler} = require('../src/popup/utterance_assembler');
const {TranscriptController} = require('../src/popup/transcript_controller');
const {ContextualTranslator} = require('../src/popup/contextual_translator');
global.window = {};
global.LiveSpeech = class {};
const {TurnProfiles} = require('../src/popup/speaker_tracker');
const turns = new UtteranceAssembler({getVideoTime:() => 0});
const heard = [];
turns.onUtteranceReady = turn => heard.push(turn);
const line = (id,text,start,speakerId='A') => ({
  id,sourceId:id,source:'asr',text,startTime:start,endTime:start+1,speakerId,
});
turns.ingestSegment(line(1,'The price did not',0));
turns.ingestSegment(line(2,'rise in June.',1));
assert.equal(heard.length,1);
assert.equal(heard[0].text,'The price did not rise in June.');
assert.equal(heard[0].duration,2);
turns.ingestSegment(line(3,'What if',3));
turns.ingestSegment(line(4,'No.',4,'B'));
assert.deepEqual(heard.slice(-2).map(s=>s.text),['What if','No.']);
turns.ingestSegment(line(5,'Old words',5));
turns.setGeneration(1);
turns.ingestSegment({...line(6,'Obsolete.',6),generation:0});
assert.deepEqual(turns.flushAll(),[]);
turns.ingestSegment(line(7,'A final fragment',7));
turns.flushAll();
assert.equal(heard.at(-1).text,'A final fragment');
{
  // Deadline flush: a lone non-terminal fragment is held for the next
  // fragment, then flushed when the hold expires (fake timers).
  const realSet = global.setTimeout, realClear = global.clearTimeout;
  let cb = null, ms = null;
  global.setTimeout = (fn, delay) => { cb = fn; ms = delay; return 1; };
  global.clearTimeout = () => {};
  try {
    const t2 = new UtteranceAssembler({getVideoTime:() => 0, holdMs:50, maxHoldMs:5000});
    const heard2 = [];
    t2.onUtteranceReady = u => heard2.push(u);
    t2.ingestSegment(line(10,'A lone fragment',10));
    assert.equal(heard2.length, 0, 'fragment held for a possible continuation');
    assert.ok(ms >= 0 && ms <= 50, `deadline armed within hold (${ms}ms)`);
    t2.ingestSegment(line(11,'continues here.',11));
    assert.equal(heard2.length, 1, 'completed sentence flushes immediately');
    assert.equal(heard2[0].text, 'A lone fragment continues here.');
    t2.ingestSegment(line(12,'Another lone fragment',12));
    cb();
    assert.equal(heard2.length, 2, 'deadline flushes a fragment with no continuation');
    assert.equal(heard2[1].text, 'Another lone fragment');
    t2.ingestSegment(line(13,'And I want...',13));
    assert.equal(heard2.length, 2, 'ellipsis fragment is not a sentence boundary');
    t2.ingestSegment(line(14,'to understand.',14));
    assert.equal(heard2.length, 3, 'continuation merges after an ellipsis fragment');
    assert.equal(heard2[2].text, 'And I want... to understand.');
  } finally {
    global.setTimeout = realSet; global.clearTimeout = realClear;
  }
}
const tc = new TranscriptController();
for (const start of [0,4,16]) {
  const cap = tc.ingestCaption(line(start,'Welcome to our show.',start),'asr',start);
  const segments = tc.reconcile(cap) || tc.forceCommit(cap,'asr');
  assert.equal(segments[0].text,'Welcome to our show.');
}
tc.reset();
const profiles = new TurnProfiles();
const vec = index => Array.from({length:256},(_,i)=>Number(i===index));
assert.deepEqual([0,0,1,0,1].map(i=>profiles.classify(vec(i)).speakerId),['A','A','B','A','B']);
assert.equal(profiles.classify(null).uncertain,true);
assert.equal(profiles.classify(vec(2)).uncertain,true);
assert.equal(profiles.centers.length,2);
const tracker = new window.SpeakerTracker(null,()=>{});
tracker.turns = [{start:10,end:11,speakerId:'A'},{start:11,end:13,speakerId:'B'}];
const split = tracker.split({words:[
  {text:'Hello.',start:0,end:0.85},{text:' Hi.',start:1.1,end:1.8},
]},10,1);
assert.deepEqual(split.map(w=>w.text),['Hello.','Hi.']);
const ctx = new ContextualTranslator();
ctx.setContext('tab1','id','en','te-IN');
ctx.addTurn('A','Which way should we turn?','');
assert.equal(ctx.prepare('Right.','B'),'To the right.');
assert.equal(ctx.prepare('Right?','B'),'Right?');
ctx.addTurn('A','Did you see that?','');
assert.equal(ctx.prepare('Right.','B'),'Yes.');
assert.equal(ctx.prepare('No?','B'),'No?');
console.log('PASS podcast boundaries, repetition, speaker labels, word timing and context');
require('../src/popup/video_buffer');
const delayed = new window.VideoBuffer({video:{currentTime:0},scheduler:{segments:[]}},8);
delayed.clock = {currentTime:10};
delayed.output = {playbackRate:1};
const queue = delayed.owner.scheduler.segments;
queue.push({state:'completed',targetEnd:9.6},{state:'ready',targetStart:12});
assert.equal(delayed.recoveryRate(6),1.5);
assert.equal(delayed.recoveryRate(0),1);
queue[1].state='playing';
assert.equal(delayed.recoveryRate(6),1.25);
queue[1].state='ready';
queue[1].targetStart=10.1;
assert.equal(delayed.recoveryRate(6),1.12);
console.log('PASS bounded recovery in prepared gaps only');
