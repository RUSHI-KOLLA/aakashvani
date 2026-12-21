"""Run using backend/venv/bin/python from the project root with cached models."""
import json
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path('backend').resolve()))
from app.services.local_translate_service import translate

turns = json.loads(subprocess.check_output(['node','-e',"""
const {ContextualTranslator}=require('./extension/src/popup/contextual_translator');
const {UtteranceAssembler}=require('./extension/src/popup/utterance_assembler');
const turns=require('./extension/tests/fixtures/podcast_turns.json');
const c=new ContextualTranslator();
const u=new UtteranceAssembler();
let i=0;
c.setContext('test','podcast','en-IN','te-IN');
for (const row of turns) {
  const complete=[];
  u.onUtteranceReady=seg=>{
    complete.push(c.prepare(seg.text,row.speakerId));
    c.addTurn(row.speakerId,seg.text,null);
  };
  for (const text of row.fragments) {
    u.ingestSegment({text,speakerId:row.speakerId,startTime:i,endTime:i+1,id:String(i++)});
  }
  u.flushAll();
  row.complete=complete;
}
console.log(JSON.stringify(turns));
"""]))
out = Path('docs/PODCAST_TRANSLATIONS.md')
with out.open('w') as report:
    print('# Local translation comparison\n',file=report)
    print('Synthetic podcast turns translated with local IndicTrans2. The baseline translates each supplied fragment independently. The revised column uses the extension assembler and context rules. These are raw outputs for human review.\n',file=report)
    for lang in ['te-IN','hi-IN']:
        print('## '+lang+'\n',file=report)
        print('| English | Fragment baseline | Revised | Review focus |\n|---|---|---|---|', file=report)
        memo = {}
        def render(lines):
            for line in lines:
                if line not in memo:
                    memo[line] = translate(line,lang)
            return ' '.join(memo[line] for line in lines).replace('|','\\|')
        for row in turns:
            print('|', ' '.join(row['fragments']), '|',render(row['fragments']), '|',
                  render(row['complete']),'|',row['check'],'|',file=report,flush=True)
        print(file=report)
