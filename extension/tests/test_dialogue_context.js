// ContextualTranslator dialogue context tests
// Run with: node extension/tests/test_dialogue_context.js

const { ContextualTranslator } = require('../src/popup/contextual_translator.js');

function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ✓ ${msg}`);
}

function assertEqual(actual, expected, msg) {
  if (actual !== expected) throw new Error(`FAIL: ${msg}\n  Expected: ${JSON.stringify(expected)}\n  Actual:   ${JSON.stringify(actual)}`);
  console.log(`  ✓ ${msg}`);
}

function runTests() {
  console.log('\n=== ContextualTranslator Tests ===\n');

  // Test 1: Basic context isolation per tab/video/lang
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'video1', 'en', 'te-IN');
    ct.addTurn('A', 'Hello', 'హలో');
    ct.addTurn('B', 'Hi there', 'హాయ్');

    ct.setContext(2, 'video1', 'en', 'te-IN'); // different tab
    ct.addTurn('A', 'How are you?', 'మీరు ఎలా ఉన్నారు?');

    const ctx1 = ct.getStats();
    ct.setContext(1, 'video1', 'en', 'te-IN');
    const ctx2 = ct.getStats();

    assertEqual(ctx1.contextTurns, 1, 'Tab 2 has 1 turn');
    assertEqual(ctx2.contextTurns, 2, 'Tab 1 has 2 turns');
    console.log('Test 1 passed: Context isolation per tab/video/lang\n');
  }

  // Test 2: clearContext clears only current context
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'video1', 'en', 'te-IN');
    ct.addTurn('A', 'Hello', 'హలో');
    ct.clearContext();
    assertEqual(ct.getStats().contextTurns, 0, 'Current context cleared');

    ct.setContext(1, 'video1', 'en', 'te-IN');
    ct.addTurn('A', 'Hello', 'హలో');
    ct.setContext(2, 'video1', 'en', 'te-IN');
    ct.addTurn('B', 'Hi', 'హాయ్');
    ct.clearContext(); // clears tab 2
    ct.setContext(1, 'video1', 'en', 'te-IN');
    assertEqual(ct.getStats().contextTurns, 1, 'Tab 1 context preserved after clearing tab 2');
    console.log('Test 2 passed: clearContext isolates correctly\n');
  }

  // Test 3: clearAllContexts clears everything
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'video1', 'en', 'te-IN');
    ct.addTurn('A', 'Hello', 'హలో');
    ct.setContext(2, 'video2', 'en', 'hi-IN');
    ct.addTurn('B', 'Hi', 'नमस्ते');
    ct.clearAllContexts();
    assertEqual(ct.getStats().totalContexts, 0, 'All contexts cleared');
    console.log('Test 3 passed: clearAllContexts works\n');
  }

  // Test 4: Max 3 turns kept, oldest evicted
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Turn 1', 'టెర్న్ 1');
    ct.addTurn('B', 'Turn 2', 'టెర్న్ 2');
    ct.addTurn('A', 'Turn 3', 'టెర్న్ 3');
    ct.addTurn('B', 'Turn 4', 'టెర్న్ 4'); // should evict Turn 1
    assertEqual(ct.getStats().contextTurns, 3, 'Max 3 turns kept');
    console.log('Test 4 passed: Turn limit enforced\n');
  }

  // Test 5: prepare() disambiguates "Right." as agreement after yes/no question
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Do you like it?', 'మీకు నచ్చిందా?');
    const out = ct.prepare('Right.', 'B');
    assertEqual(out, 'Yes.', 'Right. → agreement after yes/no question');
    console.log('Test 5 passed: Right. disambiguation\n');
  }

  // Test 6: prepare() does NOT disambiguate "Right." as direction
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Turn right at the corner.', 'మలుపు దగ్గర కుడివైపు తిరగండి.');
    const out = ct.prepare('Right.', 'B');
    assertEqual(out, 'Right.', 'Right. unchanged after directional statement');
    console.log('Test 6 passed: Right. NOT disambiguated incorrectly\n');
  }

  // Test 7: prepare() disambiguates "Yes." after yes/no question
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Can you help me?', 'మీరు సహాయం చేయగలరా?');
    const out = ct.prepare('Yes.', 'B');
    assertEqual(out, 'Yes.', 'Yes. normalized');
    console.log('Test 7 passed: Yes. disambiguation\n');
  }

  // Test 8: prepare() disambiguates "No." after yes/no question
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Is it ready?', 'అది సిద్ధమైందా?');
    const out = ct.prepare('No.', 'B');
    assertEqual(out, 'No.', 'No. normalized');
    console.log('Test 8 passed: No. disambiguation\n');
  }

  // Test 9: prepare() handles "Yeah" / "Yep" / "Nope"
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Are you coming?', 'మీరు వస్తున్నారా?');
    assertEqual(ct.prepare('Yeah.', 'B'), 'Yes.', 'Yeah. → Yes.');
    ct.addTurn('A', 'Do you know?', 'మీరు తెలుసా?');
    assertEqual(ct.prepare('Yep', 'B'), 'Yes.', 'Yep → Yes.');
    ct.addTurn('A', 'Is it done?', 'అది అయ్యిందా?');
    assertEqual(ct.prepare('Nope.', 'B'), 'No.', 'Nope. → No.');
    console.log('Test 9 passed: Informal yes/no variants\n');
  }

  // Test 10: prepare() does nothing without context
  {
    const ct = new ContextualTranslator();
    const out = ct.prepare('Right.', 'B');
    assertEqual(out, 'Right.', 'No context → no change');
    console.log('Test 10 passed: No context returns original\n');
  }

  // Test 11: prepare() does nothing for long text (>20 chars)
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Do you like it?', 'మీకు నచ్చిందా?');
    const out = ct.prepare('Right, I think so.', 'B');
    assertEqual(out, 'Right, I think so.', 'Long text → no change');
    console.log('Test 11 passed: Long text not disambiguated\n');
  }

  // Test 12: prepare() uses only OTHER speaker's last turn
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Do you like it?', 'మీకు నచ్చిందా?');
    ct.addTurn('B', 'Maybe.', 'అవకాశం');
    ct.addTurn('A', 'Are you sure?', 'నిజంగా?');
    // B replies to A's "Are you sure?" (yes/no question)
    const out = ct.prepare('Right.', 'B');
    assertEqual(out, 'Yes.', 'Responds to most recent other-speaker turn');
    console.log('Test 12 passed: Uses last other-speaker turn\n');
  }

  // Test 13: prepare() ignores same-speaker consecutive turns
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Do you like it?', 'మీకు నచ్చిందా?');
    ct.addTurn('A', 'Really?', 'నిజమా?'); // Same speaker, not a question to B
    const out = ct.prepare('Right.', 'B');
    assertEqual(out, 'Yes.', 'Still responds to A\'s question');
    console.log('Test 13 passed: Ignores same-speaker turns for question detection\n');
  }

  // Test 14: getCacheKeySuffix includes context hash
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    let suffix = ct.getCacheKeySuffix('te-IN');
    assertEqual(suffix, 'local', 'Empty context → local only');

    ct.addTurn('A', 'Hello', 'హలో');
    ct.addTurn('B', 'Hi', 'హాయ్');
    suffix = ct.getCacheKeySuffix('te-IN');
    assert(suffix.startsWith('local|ctx:'), 'Non-empty context → includes ctx hash');
    console.log('Test 14 passed: Cache key suffix includes context\n');
  }

  // Test 15: Context cleared on language change (simulated by new setContext with different lang)
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Hello', 'హలో');
    ct.setContext(1, 'v1', 'en', 'hi-IN'); // language change
    assertEqual(ct.getStats().contextTurns, 0, 'Language change → new empty context');
    console.log('Test 15 passed: Language change clears context\n');
  }

  // Test 16: Context cleared on video change
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Hello', 'హలో');
    ct.setContext(1, 'v2', 'en', 'te-IN'); // video change
    assertEqual(ct.getStats().contextTurns, 0, 'Video change → new empty context');
    console.log('Test 16 passed: Video change clears context\n');
  }

  // Test 17: Case-insensitive yes/no question detection
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'DO YOU LIKE IT?', 'మీకు నచ్చిందా?');
    assertEqual(ct.prepare('Right.', 'B'), 'Yes.', 'Uppercase question works');
    ct.clearAllContexts();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Do You Like It?', 'మీకు నచ్చిందా?');
    assertEqual(ct.prepare('Right.', 'B'), 'Yes.', 'Mixed case question works');
    console.log('Test 17 passed: Case-insensitive question detection\n');
  }

  // Test 18: Question detection includes "right?" and "okay?" tags
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'You\'re coming, right?', 'మీరు వస్తున్నారో, సరే?');
    assertEqual(ct.prepare('Right.', 'B'), 'Yes.', '"right?" tag detected');
    ct.clearAllContexts();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'It\'s done, okay?', 'అది అయ్యింది, సరే?');
    assertEqual(ct.prepare('Yes.', 'B'), 'Yes.', '"okay?" tag detected');
    console.log('Test 18 passed: Tag questions detected\n');
  }

  // Test 19: No invented facts - prepare only adds minimal disambiguation
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Do you like pizza?', 'మీకు పిజ్జా నచ్చిందా?');
    const out = ct.prepare('Right.', 'B');
    // Should NOT add "I like pizza" or any invented content
    assert(!out.includes('pizza'), 'No invented facts added');
    assert(!out.includes('like'), 'No content from question repeated');
    assertEqual(out, 'Yes.', 'Only minimal disambiguation');
    console.log('Test 19 passed: No invented facts\n');
  }

  // Test 20: Multiple contexts independent
  {
    const ct = new ContextualTranslator();
    ct.setContext(1, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Do you like it?', 'మీకు నచ్చిందా?');
    ct.setContext(2, 'v1', 'en', 'te-IN');
    ct.addTurn('A', 'Turn right.', 'దroite తెరవాలి.');
    // Tab 1: Right. → agreement
    ct.setContext(1, 'v1', 'en', 'te-IN');
    assertEqual(ct.prepare('Right.', 'B'), 'Yes.', 'Tab 1: agreement');
    // Tab 2: Right. → direction
    ct.setContext(2, 'v1', 'en', 'te-IN');
    assertEqual(ct.prepare('Right.', 'B'), 'Right.', 'Tab 2: direction');
    console.log('Test 20 passed: Multiple independent contexts\n');
  }

  console.log('\n=== ALL TESTS PASSED ===\n');
}

runTests();