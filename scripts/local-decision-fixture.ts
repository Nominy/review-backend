// Run from the parent checkout. Only modelInput enters D1. Labels score the result afterwards.
import { localReviewInputs } from '../src/apps/review/local-decisions';
import { smokeState, type EvalSegment } from '../src/apps/review/smoke-state';
import { readPrivateText } from '../src/shared/private-data';
import { decisionState, workspaceQuestions } from '../../../shared/babel-inference/packages/babel-lfm3/src/d1-questionnaire';
import { decisionBatches } from '../../../shared/babel-inference/packages/babel-lfm3/bench/d1-balanced-readout';

type SmokeCase = { id: string; originalSegments: EvalSegment[]; currentSegments: EvalSegment[]; requiredFindings: string[]; allowedFindings?: string[] };
const rawCases = readPrivateText('src/apps/review/smoke-eval-cases.json');
const cases: SmokeCase[] = rawCases ? JSON.parse(rawCases) as SmokeCase[] : [];

const id=process.argv[2];
let before:EvalSegment[],after:EvalSegment[],required:string[]=[],allowed:string[]=[],expectedByQuestion:Record<string,string>|undefined;
if(id==='--circuit-controls') {
  const comma='punctuation_formatting.zapyatye_u_mezhdometiy',terminal='punctuation_formatting.net_znaka_kontsa_segmenta';
  // One real-shaped multi-edit snapshot. The last three pairs did not occur in the short-order pilot.
  const pairs=[['Ну в общем, ладно.','Ну, в общем, ладно.',comma],['Она уже вернулась','Она уже вернулась.',terminal],
    ['Я думал что поезд ушёл.','Я думал, что поезд ушёл.','none'],['Ой я опоздал!','Ой, я опоздал!',comma]];
  const segments=(which:number)=>pairs.map((pair,i)=>({id:`s${i+1}`,text:pair[which],startTimeInSeconds:3*i,endTimeInSeconds:3*i+2}));
  before=segments(0);after=segments(1);expectedByQuestion=Object.fromEntries(pairs.map((p,i)=>[`change_${i+1}`,p[2]]));
} else {
  const item=cases.find(c=>c.id===id);if(!item)throw Error('Unknown labeled fixture.');
  before=item.originalSegments;after=item.currentSegments;required=item.requiredFindings;allowed=item.allowedFindings??[];
}
const {state,rules,questions,deterministic}=localReviewInputs({original:smokeState(id,1,before),current:smokeState(id,2,after),reviewActionId:id});
let modelInput={state:decisionState(state,questions),questions:workspaceQuestions(questions)},poolSpec:Record<string,string[]>|undefined;
if(process.argv.includes('--balance-codes')){
  const batches=[...decisionBatches(questions.map(item=>({...item,balanceCodes:Object.keys(item.question.criteria).length<6})))];
  if(batches.length!==1)throw Error('This diagnostic expects one packed classifier batch.');
  const batch=batches[0];modelInput={state:decisionState(state,batch.items.map(x=>x.item)),questions:batch.questions};
  poolSpec=Object.fromEntries(batch.items.map(({item,slots})=>[item.id,slots]));
}
if(expectedByQuestion&&(questions.length!==before.length||deterministic.length||questions.some((q,i)=>q.evidence.type!=='TEXT CHANGE'||!('L1' in q.evidence)||q.evidence.L1!==before[i].text)))throw Error('Unexpected control attribution');
console.log(JSON.stringify({id,rules,fullGuide:state.guidelines,questions,deterministic,modelInput,poolSpec,required,allowed,expectedByQuestion}));
