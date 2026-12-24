"""Read stdout from benchmark-podcast.py and score the known four-second turns."""
import json
import math
import statistics
import sys

rows = [json.loads(line) for line in sys.stdin if line.startswith('{"cues":')]
if not rows:
    sys.exit("No playback samples")
end = rows[-1]['source'] - rows[-1].get('delay',0)
# Ignore the incomplete last turn.
expected = math.floor(end / 4)
cues = [cue for row in rows for cue in row['cues']]
slots = {}
for cue in cues:
    slot = round(cue['start']/4)
    if 0 <= slot < expected:
        slots.setdefault(slot,[]).append(cue)
missing = [slot for slot in range(expected) if slot not in slots]
extra = sum(len(v)-1 for v in slots.values())
assigned = [(k,v[0]) for k,v in slots.items()]
correct = sum(c.get('speaker') == ('B' if k%2 else 'A') for k,c in assigned)
uncertain = sum(c.get('uncertain',True) for k,c in assigned)
times = sorted(abs(c['offset']) for c in cues if c.get('offset') is not None)
delays = [r['delay'] for r in rows if 'delay' in r]
print('Elapsed source seconds',round(rows[-1]['source'],1))
print('Full slots',expected,'matched',len(slots),'missing indexes',missing,'duplicate slots',extra)
print('Correct speaker labels',correct,'of',len(assigned),'uncertain or absent',uncertain)
print('Reported drops',rows[-1]['drops'],'speaker windows dropped',rows[-1].get('speakerDrops'))
if times:
    print('Cue starts',len(times),'median ms',statistics.median(times),'p95 ms',times[math.ceil(.95*len(times))-1],
          'max ms',max(times),'within 250ms',sum(x<=250 for x in times))
if delays:
    print('Buffered samples',len(delays),'of',len(rows),'median s',round(statistics.median(delays),2),
          'max s',round(max(delays),2))

for mode, buffered in [('Buffered', True), ('Direct', False)]:
    offsets = sorted(abs(c['offset']) for r in rows if ('delay' in r) == buffered
                     for c in r['cues'] if c.get('offset') is not None)
    if offsets:
        print(mode, 'starts', len(offsets), 'median ms', statistics.median(offsets),
              'p95 ms', offsets[math.ceil(.95*len(offsets))-1], 'max ms', max(offsets),
              'within 250ms', sum(x<=250 for x in offsets))
