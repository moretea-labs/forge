import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ensureControllerHome } from '../../src/effects/controller-home';
import { registerRepository } from '../../src/runtime/repositories/registry';
import {
  createRequirement,
  reviseRequirementSemantic,
} from '../../src/runtime/control-plane/persistence/requirement-store';
import { createPlanSemanticContext } from '../../src/runtime/control-plane/facade/plan-contract-store';
import {
  activeAutopilotGrant,
  authorizeAutopilot,
  resumeAutopilot,
  startAutopilot,
} from '../../src/runtime/autopilot/service';
import {
  createAutopilotRun,
  defaultAutopilotPolicy,
  readAutopilotRun,
  updateAutopilotRun,
} from '../../src/runtime/autopilot/store';
import { autopilotPendingProcess, autopilotTerminalProcessEvidence, runAutopilotLoop } from '../../src/runtime/autopilot/runner';
import type { ProcessHandle } from '../../src/runtime/execution/process-runtime/types';
import { spawnManagedProcess } from '../../src/runtime/execution/process-runtime/runtime';
import { clearLightweightProcessMemoryForTest, startLightweightRepositoryCommand } from '../../src/runtime/execution/process-runtime/lightweight-managed';
import { executionIdentityForRepository } from '../../src/runtime/control-plane/execution/execution-identity';
import { waitRepositoryCommandProcess } from '../../src/runtime/execution/process-runtime/command-facade';
import { claimProcessRequest } from '../../src/runtime/execution/process-runtime/store';
import { readAutopilotProviderApiKey, readAutopilotProviderProfile } from '../../src/runtime/autopilot/provider-config';

const authorize = (
  input: Omit<Parameters<typeof authorizeAutopilot>[0], 'expectedRequirementRevision'> & { expectedRequirementRevision?: number },
) => authorizeAutopilot({ ...input, expectedRequirementRevision: input.expectedRequirementRevision ?? 1 });

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true});
});

function tempRoot(prefix:string): string {
  const root = mkdtempSync(join(tmpdir(),prefix));
  roots.push(root);
  return root;
}
function git(root:string,...args:string[]): string {
  return execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
}
function fixture(name:string) {
  const controllerHome=tempRoot(`forge-autopilot-${name}-home-`);
  const repoRoot=tempRoot(`forge-autopilot-${name}-repo-`);
  mkdirSync(join(repoRoot,'src'),{recursive:true});
  writeFileSync(join(repoRoot,'src','index.ts'),'export const ready = true;\n');
  git(repoRoot,'init','-b','main');
  git(repoRoot,'config','user.email','test@example.com');
  git(repoRoot,'config','user.name','Forge Test');
  git(repoRoot,'add','.');
  git(repoRoot,'commit','-m','init');
  ensureControllerHome(controllerHome);
  const repository=registerRepository({path:repoRoot,controllerHome,displayName:name});
  createRequirement({controllerHome},{
    requirementId:'REQ-AUTO',
    title:'Autopilot',
    outcomeStatement:'Deliver the approved autonomous slice.',
    acceptanceCriteria:['Keep ordinary Forge use Requirement-optional.'],
  });
  return {controllerHome,repoRoot,repository};
}
function response(toolName:string,args:Record<string,unknown>,usage={prompt_tokens:10,completion_tokens:5,total_tokens:15}) {
  return new Response(JSON.stringify({
    choices:[{message:{
      role:'assistant',
      content:null,
      tool_calls:[{id:'call-1',type:'function',function:{name:toolName,arguments:JSON.stringify(args)}}],
    }}],
    usage,
  }),{status:200,headers:{'content-type':'application/json'}});
}
function responsesResponse(toolName:string,args:Record<string,unknown>,usage={input_tokens:17,output_tokens:5,total_tokens:22}) {
  return new Response(JSON.stringify({
    output:[{
      type:'function_call',
      id:'fc-1',
      call_id:'call-r1',
      name:toolName,
      arguments:JSON.stringify(args),
    }],
    usage,
  }),{status:200,headers:{'content-type':'application/json'}});
}

const executeCommandDefinition=[{
  name:'execute_command',
  description:'Execute a bounded repository command.',
  inputSchema:{type:'object',properties:{command:{}}},
}];

describe('Requirement Autopilot',() => {
  test('persists GlobalScheduler dispatch provenance on the durable AutopilotRun', () => {
    const fx = fixture('scheduler-dispatch-source');
    const run = createAutopilotRun(fx.controllerHome, {
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      requirementId: 'REQ-AUTO',
      requirementRevision: 1,
      grantId: 'grant-scheduler-test',
      policy: defaultAutopilotPolicy({ endpoint:'https://api.example.invalid/v1', model:'model' }),
      dispatchSource: 'global_scheduler',
    });

    expect(run.value.dispatchSource).toBe('global_scheduler');
    expect(readAutopilotRun(fx.controllerHome, fx.repository.repoId, 'REQ-AUTO')?.value.dispatchSource)
      .toBe('global_scheduler');
  });

  test('distinguishes accepted Process handles from terminal command evidence',() => {
    expect(autopilotPendingProcess({structuredContent:{accepted:true,status:'running',processId:'proc_test_123',timeoutMs:300_000}}))
      .toEqual({pending:true,processId:'proc_test_123',timeoutMs:300_000});
    expect(autopilotPendingProcess({accepted:true,status:'succeeded',processId:'proc_test_123'}))
      .toEqual({pending:false});
    expect(autopilotPendingProcess({accepted:true,status:'running',processId:'bad-id'}))
      .toEqual({pending:true});
    const lightweightId = 'lightweight:12345678-1234-1234-1234-123456789abc';
    expect(autopilotPendingProcess({structuredContent:{accepted:true,status:'running',processId:lightweightId}}))
      .toEqual({pending:true,processId:lightweightId});
    const terminal = (status:string,completed:boolean,exitCode:number): ProcessHandle => ({
      processId:'proc_test_123',commandId:'test',status:status as ProcessHandle['status'],
      completed,exitCode,ok:status==='succeeded',route:'managed',contractStatus:'succeeded',
      startedAt:'2026-11-09T00:00:00Z',interactiveWaitMs:0,timeoutMs:30_000,
      durableSideEffects:{executionJobCount:0,localJobCount:0,workerSpawnCount:0,projectionUpdateCount:0},
    });
    expect(autopilotTerminalProcessEvidence(terminal('running',false,0))).toBeUndefined();
    expect(autopilotTerminalProcessEvidence(terminal('completed_unknown',true,0))).toBeUndefined();
    expect(autopilotTerminalProcessEvidence(terminal('succeeded',true,0)))?.toMatchObject({
      completed:true,status:'succeeded',ok:true,processId:'proc_test_123',exitCode:0,
    });
    expect(autopilotTerminalProcessEvidence(terminal('failed',true,1)))?.toMatchObject({
      completed:true,status:'failed',ok:false,processId:'proc_test_123',exitCode:1,
    });
  });

  test('pauses on an accepted command with missing Process identity instead of treating it as completed',async() => {
    const fx=fixture('pending-without-identity');
    const enrolled=authorize({controllerHome:fx.controllerHome,repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',confirmAuthorization:true,policy:{endpoint:'https://example.invalid/v1',protocol:'chat_completions',model:'fixture-model',
        maxTurns:3,maxToolCalls:3,maxTotalTokens:20_000,
      }});
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',requirementRevision:1,grantId:enrolled.grant.grantId,policy:enrolled.policy,
    });
    let modelRounds=0;
    await runAutopilotLoop(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,{
      toolDefinitions:executeCommandDefinition,
      executeTool:async()=>({structuredContent:{accepted:true,status:'running'}}),
      validateAuthorization:()=>({ok:true}),
      modelRound:async()=>{
        modelRounds+=1;
        return {choices:[{message:{role:'assistant',content:null,tool_calls:[{
          id:'call-running',type:'function',function:{name:'execute_command',arguments:JSON.stringify({command:['cargo','test']})},
        }]}}],usage:{prompt_tokens:100,completion_tokens:30,total_tokens:130}};
      },
    });
    const run=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value;
    expect(modelRounds).toBe(1);
    expect(run?.status).toBe('paused');
    expect(run?.stopReason).toBe('process_identity_missing');
  });
  test('joins a real managed Process terminal before the model makes a completion decision',async() => {
    const fx=fixture('real-process-join');
    const enrolled=authorize({controllerHome:fx.controllerHome,repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',confirmAuthorization:true,policy:{endpoint:'https://example.invalid/v1',protocol:'chat_completions',model:'fixture-model',
        maxTurns:3,maxToolCalls:3,maxTotalTokens:20_000,
      }});
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',requirementRevision:1,grantId:enrolled.grant.grantId,policy:enrolled.policy,
    });
    let modelRounds=0;
    let acceptedProcessId:string|undefined;
    await runAutopilotLoop(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,{
      toolDefinitions:executeCommandDefinition,
      validateAuthorization:()=>({ok:true}),
      executeTool:async()=>{
        const process=await spawnManagedProcess({
          controllerHome:fx.controllerHome,repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
          executionIdentity:executionIdentityForRepository(fx.repository),
          command:{kind:'argv',executable:'node',
            args:['-e','setTimeout(()=>{process.stdout.write("autopilot-joined");},100)'],
            cwd:fx.repoRoot},
          interactiveWaitMs:0,timeoutMs:15_000,returnHandleImmediately:true,
        });
        acceptedProcessId=process.processId;
        return {structuredContent:{accepted:true,status:'running',processId:process.processId,timeoutMs:process.timeoutMs}};
      },
      modelRound:async(input)=>{
        modelRounds+=1;
        if (modelRounds===2) {
          const messages=input.body.messages as Array<{role:string;content?:string}>;
          const terminal=JSON.parse(messages.find((message)=>message.role==='tool')?.content ?? '{}');
          expect(terminal).toMatchObject({
            processId:acceptedProcessId,completed:true,status:'succeeded',ok:true,exitCode:0,
          });
          expect(terminal.stdoutTail).toContain('autopilot-joined');
        }
        const name=modelRounds===1 ? 'execute_command' : 'forge_autopilot_decision';
        const args=modelRounds===1 ? {command:['node','-e','process.stdout.write("autopilot-joined")']}
          : {action:'complete',summary:'Real Process terminal receipt was observed.'};
        return {choices:[{message:{role:'assistant',content:null,tool_calls:[{
          id:'call-'+modelRounds,type:'function',function:{name,arguments:JSON.stringify(args)},
        }]}}],usage:{prompt_tokens:100,completion_tokens:30,total_tokens:130}};
      },
    });
    expect(modelRounds).toBe(2);
    const run=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value;
    expect(run?.status).toBe('completed');
    expect(run?.usage.toolCalls).toBe(2);
  });

  test('joins a real lightweight repository Process without duplicating the command',async() => {
    const fx=fixture('lightweight-process-join');
    const enrolled=authorize({
      controllerHome:fx.controllerHome,repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',confirmAuthorization:true,
      policy:{endpoint:'https://example.invalid/v1',protocol:'chat_completions',
        model:'fixture-model',maxTurns:3,maxToolCalls:3,maxTotalTokens:20_000},
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',requirementRevision:1,grantId:enrolled.grant.grantId,policy:enrolled.policy,
    });
    let invoked=0;
    let round=0;
    let processId='';
    await runAutopilotLoop(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,{
      toolDefinitions:executeCommandDefinition,validateAuthorization:()=>({ok:true}),
      executeTool:async(name)=>{
        if (name !== 'execute_command') return { ok: true };
        invoked+=1;
        const started=await startLightweightRepositoryCommand({
          controllerHome:fx.controllerHome,repository:fx.repository,
          execution:{command:['node','-e','setTimeout(()=>console.log("lightweight-joined"),120)']},
          interactiveWaitMs:0,timeoutMs:15_000,deferStart:true,
        });
        processId=started.handle.processId;
        expect(processId).toStartWith('lightweight:');
        return {structuredContent:{accepted:true,status:'running',processId,timeoutMs:15_000}};
      },
      modelRound:async(input)=>{
        round+=1;
        if(round===2){
          const messages=input.body.messages as Array<{role:string;content?:string}>;
          const terminal=JSON.parse(messages.find((message)=>message.role==='tool')?.content??'{}');
          expect(terminal).toMatchObject({
            processId,completed:true,status:'succeeded',ok:true,exitCode:0,
          });
          expect(terminal.stdoutTail).toContain('lightweight-joined');
          expect(messages.some((message)=>message.role==='tool'
            && message.content?.includes('AUTOPILOT_PROCESS_RESULT_REQUIRES_NEXT_MODEL_ROUND'))).toBe(true);
          expect(readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value.pendingProcessId)
            .toBe(processId);
        }
        return {choices:[{message:{
          role:'assistant',content:null,tool_calls:[{
            id:'lightweight-round-'+round,type:'function',function:{
              name:round===1?'execute_command':'forge_autopilot_decision',
              arguments:JSON.stringify(round===1?
                {command:['node','-e','console.log("lightweight-joined")']}:
                {action:'complete',summary:'Canonical lightweight Process terminal confirmed.'}),
            },
          },...(round===1?[{
            id:'later-command-skipped',type:'function',function:{
              name:'execute_command',
              arguments:JSON.stringify({command:['node','-e','console.log("SHOULD_NOT_RUN")']}),
            },
          }]:[])],
        }}],usage:{prompt_tokens:100,completion_tokens:30,total_tokens:130}};
      },
    });
    expect(round).toBe(2);
    expect(invoked).toBe(1);
    expect(readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value.status).toBe('completed');
    expect(readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value.pendingProcessId).toBeUndefined();
  });

  test('reconciles persisted lightweight Process after interrupted Agent loop without replay',async() => {
    const fx=fixture('interrupted-process-join');
    const enrolled=authorize({
      controllerHome:fx.controllerHome,repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',confirmAuthorization:true,
      policy:{endpoint:'https://example.invalid/v1',protocol:'chat_completions',
        model:'fixture-model',maxTurns:3,maxToolCalls:3,maxTotalTokens:20_000},
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',requirementRevision:1,grantId:enrolled.grant.grantId,policy:enrolled.policy,
    });
    let invoked=0;
    let processId='';
    const interruption=new AbortController();
    await runAutopilotLoop(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',interruption.signal,{
      toolDefinitions:executeCommandDefinition,validateAuthorization:()=>({ok:true}),
      executeTool:async()=>{
        invoked+=1;
        const started=await startLightweightRepositoryCommand({
          controllerHome:fx.controllerHome,repository:fx.repository,
          execution:{command:['node','-e','setTimeout(()=>console.log("restarted-agent-evidence"),120)']},
          interactiveWaitMs:0,timeoutMs:15_000,deferStart:true,
        });
        processId=started.handle.processId;
        interruption.abort(); // Transport/Agent stops after admission, not the Process.
        return {structuredContent:{accepted:true,status:'running',processId,timeoutMs:15_000}};
      },
      modelRound:async()=>({choices:[{message:{role:'assistant',content:null,tool_calls:[{
        id:'interrupted-command',type:'function',function:{
          name:'execute_command',arguments:JSON.stringify({command:['node','-e','console.log("restarted-agent-evidence")']}),
        },
      }]}}],usage:{prompt_tokens:100,completion_tokens:30,total_tokens:130}}),
    });
    expect(readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value.pendingProcessId).toBe(processId);
    expect(readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value.status).toBe('running');

    let recoveryRounds=0;
    await runAutopilotLoop(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,{
      toolDefinitions:executeCommandDefinition,validateAuthorization:()=>({ok:true}),
      executeTool:async(name)=>{ if (name !== 'execute_command') return { ok: true }; invoked+=1; throw new Error('MUST_NOT_REPLAY_PREVIOUS_COMMAND'); },
      modelRound:async(input)=>{
        recoveryRounds+=1;
        const messages=input.body.messages as Array<{role:string;content?:string}>;
        const receipt=messages.find((message)=>message.content?.includes('Recovered terminal receipt'));
        expect(receipt?.content).toContain(processId);
        expect(receipt?.content).toContain('restarted-agent-evidence');
        expect(receipt?.content).toContain('"status":"succeeded"');
        return {choices:[{message:{role:'assistant',content:null,tool_calls:[{
          id:'recovered-decision',type:'function',function:{
            name:'forge_autopilot_decision',arguments:JSON.stringify({
              action:'complete',summary:'Prior command terminal receipt reconciled from Process authority.',
            }),
          },
        }]}}],usage:{prompt_tokens:100,completion_tokens:30,total_tokens:130}};
      },
    });
    expect(invoked).toBe(1);
    expect(recoveryRounds).toBe(1);
    const completed=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value;
    expect(completed?.status).toBe('completed');
    expect(completed?.pendingProcessId).toBeUndefined();
  });

  test('fails closed on an unavailable persisted Process and does not run model or tools',async() => {
    const fx=fixture('unknown-process-on-resume');
    const enrolled=authorize({
      controllerHome:fx.controllerHome,repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',confirmAuthorization:true,
      policy:{endpoint:'https://example.invalid/v1',protocol:'chat_completions',
        model:'fixture-model',maxTurns:3,maxToolCalls:3,maxTotalTokens:20_000},
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',requirementRevision:1,grantId:enrolled.grant.grantId,policy:enrolled.policy,
    });
    const missing='lightweight:12345678-1234-1234-1234-123456789abc';
    updateAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',run=>({
      ...run,pendingProcessId:missing,
    }));
    let calls=0;
    const deps={
      toolDefinitions:executeCommandDefinition,validateAuthorization:()=>({ok:true}),
      executeTool:async()=>{calls+=1;throw new Error('UNEXPECTED_REPLAY');},
      modelRound:async()=>{calls+=1;throw new Error('UNEXPECTED_MODEL_ROUND');},
    };
    await runAutopilotLoop(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,deps);
    const paused=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value;
    expect(calls).toBe(0);
    expect(paused?.status).toBe('paused');
    expect(paused?.stopReason).toBe('process_terminal_unconfirmed:'+missing);
    expect(paused?.pendingProcessId).toBe(missing);
    await runAutopilotLoop(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,deps);
    expect(calls).toBe(0);
  });

  test('recovers the original lightweight Process by request ID after its tool response is lost',async() => {
    const fx=fixture('lost-command-receipt-recovered');
    const enrolled=authorize({
      controllerHome:fx.controllerHome,repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',confirmAuthorization:true,
      policy:{endpoint:'https://example.invalid/v1',protocol:'chat_completions',
        model:'fixture-model',maxTurns:3,maxToolCalls:3,maxTotalTokens:20_000},
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',requirementRevision:1,grantId:enrolled.grant.grantId,policy:enrolled.policy,
    });
    const command=['node','-e',"require('fs').appendFileSync('once.txt','x'); console.log('once')"];
    let admittedProcessId='';
    let admittedRequestId='';
    let toolCalls=0;
    const firstModel=async()=>({choices:[{message:{role:'assistant',content:null,tool_calls:[{
      id:'lost-command',type:'function',function:{name:'execute_command',arguments:JSON.stringify({command})},
    }]}}],usage:{prompt_tokens:100,completion_tokens:30,total_tokens:130}});
    await expect(runAutopilotLoop(
      fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,{
        toolDefinitions:executeCommandDefinition,validateAuthorization:()=>({ok:true}),modelRound:firstModel,
        executeTool:async(name,args)=>{
          expect(name).toBe('execute_command');
          toolCalls+=1;
          admittedRequestId=String(args.request_id??'');
          expect(admittedRequestId).toStartWith('autopilot_');
          expect(readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value.pendingCommandRequestId)
            .toBe(admittedRequestId);
          const started=await startLightweightRepositoryCommand({
            controllerHome:fx.controllerHome,repository:fx.repository,
            execution:{command},commandId:admittedRequestId,
            interactiveWaitMs:0,timeoutMs:15_000,deferStart:true,
          });
          admittedProcessId=started.handle.processId;
          throw new Error('SIMULATED_TOOL_RESPONSE_LOST_AFTER_ADMISSION');
        },
      }
    )).rejects.toThrow('SIMULATED_TOOL_RESPONSE_LOST_AFTER_ADMISSION');
    const interrupted=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value;
    expect(interrupted?.pendingCommandRequestId).toBe(admittedRequestId);
    expect(interrupted?.pendingProcessId).toBeUndefined();
    expect(interrupted?.status).toBe('running');
    const original=await waitRepositoryCommandProcess(fx.controllerHome,fx.repository.repoId,admittedProcessId,{timeoutMs:5_000});
    expect(original).toMatchObject({completed:true,status:'succeeded',ok:true,exitCode:0});
    expect(readFileSync(join(fx.repoRoot,'once.txt'),'utf8')).toBe('x');
    clearLightweightProcessMemoryForTest(admittedProcessId);

    let restartedModelCalls=0;
    await runAutopilotLoop(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,{
      toolDefinitions:executeCommandDefinition,validateAuthorization:()=>({ok:true}),
      modelRound:async(input)=>{
        restartedModelCalls+=1;
        const messages=input.body.messages as Array<{role:string;content?:string}>;
        const receipt=messages.find((message)=>message.content?.includes('Recovered terminal receipt'));
        expect(receipt?.content).toContain(admittedProcessId);
        expect(receipt?.content).toContain('once');
        expect(receipt?.content).toContain('\"status\":\"succeeded\"');
        return {choices:[{message:{role:'assistant',content:null,tool_calls:[{
          id:'recovered-decision',type:'function',function:{
            name:'forge_autopilot_decision',arguments:JSON.stringify({
              action:'complete',summary:'The original Process terminal receipt was recovered by its request ID.',
            }),
          },
        }]}}],usage:{prompt_tokens:100,completion_tokens:30,total_tokens:130}};
      },
      executeTool:async(name)=>{ if (name !== 'execute_command') return { ok: true }; toolCalls+=1;throw new Error('MUST_NOT_REPLAY_PREVIOUS_COMMAND');},
    });
    const completed=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value;
    expect(toolCalls).toBe(1);
    expect(restartedModelCalls).toBe(1);
    expect(completed?.status).toBe('completed');
    expect(completed?.pendingProcessId).toBeUndefined();
    expect(completed?.pendingCommandRequestId).toBeUndefined();
    expect(readFileSync(join(fx.repoRoot,'once.txt'),'utf8')).toBe('x');
  });

  test('does not attach an admission receipt from another checkout or replay an unknown request',async() => {
    const fx=fixture('lost-command-receipt-wrong-checkout');
    const enrolled=authorize({
      controllerHome:fx.controllerHome,repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',confirmAuthorization:true,
      policy:{endpoint:'https://example.invalid/v1',protocol:'chat_completions',
        model:'fixture-model',maxTurns:3,maxToolCalls:3,maxTotalTokens:20_000},
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',requirementRevision:1,grantId:enrolled.grant.grantId,policy:enrolled.policy,
    });
    const command=['node','-e',"require('fs').appendFileSync('must-not-run.txt','x')"];
    let admittedRequestId='';
    let toolCalls=0;
    const firstModel=async()=>({choices:[{message:{role:'assistant',content:null,tool_calls:[{
      id:'lost-before-admission',type:'function',function:{name:'execute_command',arguments:JSON.stringify({command})},
    }]}}],usage:{prompt_tokens:100,completion_tokens:30,total_tokens:130}});
    await expect(runAutopilotLoop(
      fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,{
        toolDefinitions:executeCommandDefinition,validateAuthorization:()=>({ok:true}),modelRound:firstModel,
        executeTool:async(_name,args)=>{
          toolCalls+=1;
          admittedRequestId=String(args.request_id??'');
          expect(readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value.pendingCommandRequestId)
            .toBe(admittedRequestId);
          throw new Error('SIMULATED_TOOL_RESPONSE_LOST_BEFORE_PROCESS_ADMISSION');
        },
      }
    )).rejects.toThrow('SIMULATED_TOOL_RESPONSE_LOST_BEFORE_PROCESS_ADMISSION');
    claimProcessRequest({
      controllerHome:fx.controllerHome,repoId:fx.repository.repoId,checkoutId:'checkout-other',
      requestId:admittedRequestId,commandFingerprint:'other-checkout-command',processId:'proc_wrong_checkout_receipt',
    });
    let restartedModelCalls=0;
    await runAutopilotLoop(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,{
      toolDefinitions:executeCommandDefinition,validateAuthorization:()=>({ok:true}),
      modelRound:async()=>{restartedModelCalls+=1;throw new Error('UNKNOWN_REQUEST_MUST_NOT_REACH_MODEL');},
      executeTool:async()=>{toolCalls+=1;throw new Error('UNKNOWN_REQUEST_MUST_NOT_REPLAY');},
    });
    const halted=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value;
    expect(halted?.status).toBe('paused');
    expect(halted?.stopReason).toBe('process_admission_unconfirmed:'+admittedRequestId);
    expect(halted?.pendingCommandRequestId).toBe(admittedRequestId);
    expect(halted?.pendingProcessId).toBeUndefined();
    expect(toolCalls).toBe(1);
    expect(restartedModelCalls).toBe(0);
    expect(() => readFileSync(join(fx.repoRoot,'must-not-run.txt'),'utf8')).toThrow();
  });

  test('resolves the exact durable Process request binding before joining an unavailable Process',async() => {
    const fx=fixture('durable-process-request-binding');
    const enrolled=authorize({
      controllerHome:fx.controllerHome,repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',confirmAuthorization:true,
      policy:{endpoint:'https://example.invalid/v1',protocol:'chat_completions',
        model:'fixture-model',maxTurns:3,maxToolCalls:3,maxTotalTokens:20_000},
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',requirementRevision:1,grantId:enrolled.grant.grantId,policy:enrolled.policy,
    });
    const requestId='autopilot_durable_request_binding';
    updateAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',run=>({
      ...run,pendingCommandRequestId:requestId,
    }));
    claimProcessRequest({
      controllerHome:fx.controllerHome,repoId:fx.repository.repoId,checkoutId:enrolled.checkoutId,
      requestId,commandFingerprint:'original-durable-command',processId:'proc_autopilot_missing_receipt',
    });
    let calls=0;
    await runAutopilotLoop(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,{
      toolDefinitions:executeCommandDefinition,validateAuthorization:()=>({ok:true}),
      modelRound:async()=>{calls+=1;throw new Error('MISSING_PROCESS_MUST_NOT_REACH_MODEL');},
      executeTool:async()=>{calls+=1;throw new Error('MISSING_PROCESS_MUST_NOT_REPLAY');},
    });
    const paused=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value;
    expect(calls).toBe(0);
    expect(paused?.status).toBe('paused');
    expect(paused?.stopReason).toBe('process_terminal_unconfirmed:proc_autopilot_missing_receipt');
    expect(paused?.pendingProcessId).toBe('proc_autopilot_missing_receipt');
    expect(paused?.pendingCommandRequestId).toBeUndefined();
  });


  test('reads the shared Desktop provider profile without copying credentials',() => {
    const home=tempRoot('forge-autopilot-provider-home-');
    const profileDir=join(home,'Library','Application Support','com.moretea.forge.desktop');
    mkdirSync(profileDir,{recursive:true});
    writeFileSync(join(profileDir,'local-api.json'),JSON.stringify({
      endpoint:'https://responses.example.invalid/v1',
      model:'responses-model',
      apiProtocol:'responses',
    }));
    expect(readAutopilotProviderProfile(home)).toEqual({
      endpoint:'https://responses.example.invalid/v1',
      protocol:'responses',
      model:'responses-model',
      source:'desktop-local-api',
    });
    expect(readAutopilotProviderApiKey('https://responses.example.invalid/v1',{},home)).toBeUndefined();
  });

  test('runs an authorized injected model policy through the Desktop model-round authority without an API key',async() => {
    const fx=fixture('model');
    const enrolled=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      policy:{
        endpoint:'https://example.invalid/v1',
        protocol:'chat_completions',
        model:'fixture-model',
        maxTurns:2,
        maxToolCalls:2,
        maxTotalTokens:4000,
      },
    });
    expect(enrolled.grant.constraints).toMatchObject({
      endpoint:'https://example.invalid/v1',
      model:'fixture-model',
    });
    let observed:Record<string,unknown>|undefined;
    startAutopilot({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,
      requirementId:'REQ-AUTO',
      dependencies:{
        toolDefinitions:[],
        executeTool:async()=>({ok:true}),
        modelRound:async(input)=>{
          observed=input.body;
          return {
            choices:[{message:{
              role:'assistant',
              content:null,
              tool_calls:[{
                id:'model-decision',
                type:'function',
                function:{
                  name:'forge_autopilot_decision',
                  arguments:JSON.stringify({
                    action:'complete',
                    summary:'injected model completed the authorized slice.',
                    evidence_refs:['commit:model'],
                  }),
                },
              }],
            }}],
            usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15},
          };
        },
      },
    });
    for (let attempt=0;attempt<50;attempt+=1) {
      if (readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value.status === 'completed') break;
      await Bun.sleep(10);
    }
    expect(observed?.model).toBe('fixture-model');
    expect(Array.isArray(observed?.tools)).toBe(true);
    const run=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value;
    expect(run.status).toBe('completed');
    expect(run.evidenceRefs).toEqual(['commit:model']);
  });

  test('bounds injected model context by projecting Requirement state and retaining only recent tool rounds',async() => {
    const fx=fixture('bounded-context');
    reviseRequirementSemantic({controllerHome:fx.controllerHome},'REQ-AUTO',{
      expectedRevision:1,
      progressSummary:'progress-secret-marker '.repeat(600),
      remainingWork:['remaining-work-marker'],
      acceptedEvidenceRefs:Array.from({length:40},(_,index)=>'accepted-evidence-marker-'+index),
    });
    const enrolled=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      expectedRequirementRevision:2,
      policy:{
        endpoint:'https://example.invalid/v1',
        protocol:'chat_completions',
        model:'fixture-model',
        maxTurns:12,
        maxToolCalls:12,
        maxTotalTokens:20_000,
      },
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,
      checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',
      requirementRevision:2,
      grantId:enrolled.grant.grantId,
      policy:enrolled.policy,
    });
    const observedBodies:Record<string,unknown>[]=[];
    let round=0;
    await runAutopilotLoop(
      fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,
      {
        toolDefinitions:executeCommandDefinition,
        executeTool:async()=>({ok:true,large:'x'.repeat(20_000)}),
        validateAuthorization:()=>({ok:true}),
        modelRound:async(input)=>{
          observedBodies.push(input.body);
          round+=1;
          const decision=round >= 9;
          return {
            choices:[{message:{
              role:'assistant',
              content:null,
              tool_calls:[{
                id:'call-'+round,
                type:'function',
                function:{
                  name:decision ? 'forge_autopilot_decision' : 'execute_command',
                  arguments:JSON.stringify(decision
                    ? {action:'complete',summary:'bounded context verified'}
                    : {command:['git','status','--short']}),
                },
              }],
            }}],
            usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},
          };
        },
      },
    );
    const firstMessages=observedBodies[0].messages as Array<Record<string,unknown>>;
    const system=String(firstMessages[0]?.content ?? '');
    expect(system).toContain('remaining-work-marker');
    expect(system).not.toContain('progress-secret-marker');
    expect(system).not.toContain('accepted-evidence-marker');
    const finalMessages=observedBodies.at(-1)?.messages as Array<Record<string,unknown>>;
    expect(finalMessages.length).toBeLessThanOrEqual(15);
    expect(String(finalMessages[2]?.content ?? '')).toContain('Earlier repository exploration was compacted');
    const toolContents=finalMessages.filter((message)=>message.role==='tool').map((message)=>String(message.content ?? ''));
    expect(toolContents.every((content)=>content.length <= 6_000)).toBe(true);
  });

  test('normalizes injected model argv strings and stops repeated read-only exploration after six calls',async() => {
    const fx=fixture('inspection-guard');
    const enrolled=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      policy:{
        endpoint:'https://example.invalid/v1',
        protocol:'chat_completions',
        model:'fixture-model',
        maxTurns:10,
        maxToolCalls:12,
        maxTotalTokens:20_000,
      },
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,
      checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',
      requirementRevision:1,
      grantId:enrolled.grant.grantId,
      policy:enrolled.policy,
    });
    const observedCommands:unknown[]=[];
    let round=0;
    await runAutopilotLoop(
      fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,
      {
        toolDefinitions:executeCommandDefinition,
        validateAuthorization:()=>({ok:true}),
        executeTool:async(name,args)=>{
          if (name !== 'execute_command') return { ok: true };
          observedCommands.push(args.command);
          return {ok:true};
        },
        modelRound:async()=>{
          round+=1;
          const decision=round >= 8;
          return {
            choices:[{message:{
              role:'assistant',
              content:null,
              tool_calls:[{
                id:'guard-'+round,
                type:'function',
                function:{
                  name:decision ? 'forge_autopilot_decision' : 'execute_command',
                  arguments:JSON.stringify(decision
                    ? {action:'complete',summary:'inspection guard converged'}
                    : {command:JSON.stringify(['git','status','--short'])}),
                },
              }],
            }}],
            usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},
          };
        },
      },
    );
    expect(observedCommands).toHaveLength(6);
    expect(observedCommands[0]).toEqual(['git','status','--short']);
    const run=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value;
    expect(run.status).toBe('completed');
    expect(run.inspectionStreak).toBe(0);
    expect(run.recentToolNames).toContain('execute_command:inspection_blocked');
    expect(run.recentToolNames?.at(-1)).toBe('forge_autopilot_decision');
  });

  test('reauthorizes a budget-paused run in place and preserves its lifecycle identity',async() => {
    const fx=fixture('budget-refresh');
    const first=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      policy:{maxTotalTokens:1_000,maxTurns:4,maxToolCalls:6},
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,
      checkoutId:first.checkoutId,
      requirementId:'REQ-AUTO',
      requirementRevision:1,
      grantId:first.grant.grantId,
      policy:first.policy,
    });
    await runAutopilotLoop(
      fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,
      {
        apiKey:'fixture-key',
        toolDefinitions:[],
        executeTool:async()=>({}),
        validateAuthorization:()=>({ok:true}),
        fetchImpl:async()=>response('forge_autopilot_decision',{
          action:'continue',summary:'continue after budget refresh',
        },{prompt_tokens:900,completion_tokens:200,total_tokens:1_100}),
      },
    );
    const paused=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value;
    expect(paused.status).toBe('paused');
    expect(paused.stopReason).toBe('max_total_tokens_reached');
    const runId=paused.runId;
    const usage={...paused.usage};
    expect(() => authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      expectedRequirementRevision:1,
      policy:{
        ...paused.policy,
        maxTotalTokens:Math.max(1_000,paused.policy.maxTotalTokens-1),
        maxTurns:Math.max(1,paused.policy.maxTurns-1),
        maxToolCalls:Math.max(1,paused.policy.maxToolCalls-1),
      },
    })).toThrow('AUTOPILOT_BUDGET_REAUTHORIZATION_INSUFFICIENT');
    expect(activeAutopilotGrant(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.grantId).toBe(first.grant.grantId);

    const second=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      policy:{maxTotalTokens:4_000,maxTurns:6,maxToolCalls:8},
    });
    const refreshed=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value;
    expect(refreshed.runId).toBe(runId);
    expect(refreshed.grantId).toBe(second.grant.grantId);
    expect(refreshed.usage).toEqual(usage);
    expect(refreshed.policy.maxTotalTokens).toBe(4_000);
    expect(refreshed.budgetBaseline).toEqual({
      totalTokens: usage.totalTokens,
      turns: usage.turns,
      toolCalls: usage.toolCalls,
    });
    expect(refreshed.status).toBe('paused');
    expect(refreshed.stopReason).toBeUndefined();

    resumeAutopilot({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,
      requirementId:'REQ-AUTO',
      dependencies:{
        apiKey:'fixture-key',toolDefinitions:[],executeTool:async()=>({}),
        fetchImpl:async()=>response('forge_autopilot_decision',{
          action:'complete',summary:'same run completed after budget refresh',
        }),
      },
    });
    for (let attempt=0;attempt<50;attempt+=1) {
      if (readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value.status === 'completed') break;
      await Bun.sleep(10);
    }
    const completed=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value;
    expect(completed.runId).toBe(runId);
    expect(completed.status).toBe('completed');
  });

  test('opens a new bounded budget window even when lifetime usage exceeds the policy hard caps',async() => {
    const fx=fixture('budget-window');
    const first=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      policy:{maxTotalTokens:500_000,maxTurns:48,maxToolCalls:128},
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,
      checkoutId:first.checkoutId,
      requirementId:'REQ-AUTO',
      requirementRevision:1,
      grantId:first.grant.grantId,
      policy:first.policy,
    });
    updateAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',(run)=>({
      ...run,
      status:'paused',
      stopReason:'max_total_tokens_reached',
      usage:{promptTokens:610_000,completionTokens:15_000,totalTokens:625_000,turns:61,toolCalls:151},
    }),'test_budget_window_fixture');
    const runId=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value.runId;
    const second=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      policy:{maxTotalTokens:500_000,maxTurns:48,maxToolCalls:128},
    });
    const refreshed=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value;
    expect(refreshed.runId).toBe(runId);
    expect(refreshed.grantId).toBe(second.grant.grantId);
    expect(refreshed.budgetBaseline).toEqual({totalTokens:625_000,turns:61,toolCalls:151});
    expect(refreshed.usage.totalTokens).toBe(625_000);
    expect(refreshed.status).toBe('paused');
    expect(refreshed.stopReason).toBeUndefined();

    resumeAutopilot({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,
      requirementId:'REQ-AUTO',
      dependencies:{
        apiKey:'fixture-key',toolDefinitions:[],executeTool:async()=>({}),
        fetchImpl:async()=>response('forge_autopilot_decision',{
          action:'complete',summary:'new budget window completed',
        },{prompt_tokens:100,completion_tokens:20,total_tokens:120}),
      },
    });
    for (let attempt=0;attempt<50;attempt+=1) {
      if (readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value.status === 'completed') break;
      await Bun.sleep(10);
    }
    const completed=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value;
    expect(completed.runId).toBe(runId);
    expect(completed.status).toBe('completed');
    expect(completed.usage.totalTokens).toBe(625_120);
  });

  test('requires explicit authorization, binds the exact Requirement revision, and replaces prior grants',() => {
    const fx=fixture('authorization');
    expect(() => authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:false,
    })).toThrow('AUTOPILOT_AUTHORIZATION_CONFIRMATION_REQUIRED');

    const first=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      policy:{maxTotalTokens:12_000,maxTurns:4,maxToolCalls:6},
    });
    expect(first.grant.constraints?.requirementRevision).toBe(1);
    expect(first.grant.riskCeiling).toBe('workspace_write');

    const second=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      policy:{maxTotalTokens:20_000,maxTurns:5,maxToolCalls:8},
    });
    expect(second.grant.grantId).not.toBe(first.grant.grantId);
    expect(activeAutopilotGrant(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.grantId)
      .toBe(second.grant.grantId);
  });

  test('rejects authorization when the reviewed Requirement revision is stale',() => {
    const fx=fixture('authorization-revision-cas');
    const first=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,
      checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
    });
    reviseRequirementSemantic({controllerHome:fx.controllerHome},'REQ-AUTO',{
      expectedRevision:1,
      outcomeStatement:'Changed after the user reviewed the previous revision.',
    });
    expect(() => authorizeAutopilot({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,
      checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      expectedRequirementRevision:1,
    })).toThrow('AUTOPILOT_REQUIREMENT_REVISION_MISMATCH');
    expect(activeAutopilotGrant(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.grantId).toBe(first.grant.grantId);
  });

  test('does not replace an active grant while execution is running or waiting for human acceptance',() => {
    for (const stopReason of [undefined,'human_checkpoint:PLAN-a']) {
      const fx=fixture(`reauthorization-blocked-${stopReason ?? 'running'}`);
      const first=authorize({
        controllerHome:fx.controllerHome,
        repoId:fx.repository.repoId,
        checkoutId:fx.repository.activeCheckoutId,
        requirementId:'REQ-AUTO',
        confirmAuthorization:true,
      });
      createAutopilotRun(fx.controllerHome,{
        repoId:fx.repository.repoId,
        checkoutId:first.checkoutId,
        requirementId:'REQ-AUTO',
        requirementRevision:1,
        grantId:first.grant.grantId,
        policy:first.policy,
      });
      if (stopReason) {
        updateAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',(run) => ({
          ...run,status:'paused',stopReason,
        }),'test_human_checkpoint_pause');
      }
      expect(() => authorize({
        controllerHome:fx.controllerHome,
        repoId:fx.repository.repoId,
        checkoutId:fx.repository.activeCheckoutId,
        requirementId:'REQ-AUTO',
        confirmAuthorization:true,
      })).toThrow('AUTOPILOT_RUN_REAUTHORIZATION_BLOCKED');
      expect(activeAutopilotGrant(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.grantId).toBe(first.grant.grantId);
    }
  });

  test('replaces a paused run after its Requirement revision changes',() => {
    const fx=fixture('stale-paused-revision');
    const first=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,
      checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,
      checkoutId:first.checkoutId,
      requirementId:'REQ-AUTO',
      requirementRevision:1,
      grantId:first.grant.grantId,
      policy:first.policy,
    });
    updateAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO',(run) => ({
      ...run,status:'paused',stopReason:'human_checkpoint:PLAN-a',
    }),'test_stale_paused_run');
    reviseRequirementSemantic({controllerHome:fx.controllerHome},'REQ-AUTO',{
      expectedRevision:1,
      outcomeStatement:'Approve the new Requirement revision.',
    });
    const second=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,
      checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      expectedRequirementRevision:2,
    });
    const run=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value;
    expect(run.status).toBe('cancelled');
    expect(run.stopReason).toBe('authorization_scope_changed');
    expect(activeAutopilotGrant(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.grantId).toBe(second.grant.grantId);
  });

  test('requires reapproval after the Requirement semantic revision changes',() => {
    const fx=fixture('revision');
    authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
    });
    reviseRequirementSemantic({controllerHome:fx.controllerHome},'REQ-AUTO',{
      expectedRevision:1,
      outcomeStatement:'Deliver the revised approved autonomous slice.',
    });
    expect(() => startAutopilot({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,
      requirementId:'REQ-AUTO',
      dependencies:{apiKey:'test',toolDefinitions:[],executeTool:async()=>({})},
    })).toThrow('AUTOPILOT_REQUIREMENT_REVISION_REAPPROVAL_REQUIRED');
  });

  test('pauses at an explicit Plan checkpoint and records provider usage',async() => {
    const fx=fixture('checkpoint');
    createPlanSemanticContext({controllerHome:fx.controllerHome,repoId:fx.repository.repoId},{
      planId:'PLAN-CHECK',
      repoId:fx.repository.repoId,
      requirementId:'REQ-AUTO',
      scopeKey:'checkpoint-plan',
      sourceBasisRevision:git(fx.repoRoot,'rev-parse','HEAD'),
      goal:'Pause for human acceptance.',
      items:[],
    });
    const enrolled=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      policy:{checkpointPlanIds:['PLAN-CHECK'],maxTurns:3,maxToolCalls:3,maxTotalTokens:10_000},
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,
      checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',
      requirementRevision:1,
      grantId:enrolled.grant.grantId,
      policy:enrolled.policy,
    });
    await runAutopilotLoop(
      fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,
      {
        apiKey:'test',
        toolDefinitions:[],
        executeTool:async()=>({}),
        validateAuthorization:()=>({ok:true}),
        fetchImpl:async()=>response('forge_autopilot_decision',{
          action:'continue',
          summary:'Checkpoint implementation is ready for acceptance.',
          current_plan_id:'PLAN-CHECK',
          evidence_refs:['commit:abc'],
        }),
      },
    );
    const run=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value;
    expect(run.status).toBe('paused');
    expect(run.stopReason).toBe('human_checkpoint:PLAN-CHECK');
    expect(run.usage).toMatchObject({promptTokens:10,completionTokens:5,totalTokens:15,turns:1,toolCalls:1});
    expect(run.evidenceRefs).toEqual(['commit:abc']);

    const resumeArgs={
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,
      requirementId:'REQ-AUTO',
      dependencies:{
        apiKey:'sk-checkpoint-test',toolDefinitions:[],executeTool:async()=>({}),
        fetchImpl:async()=>response('forge_autopilot_decision',{
          action:'complete',summary:'Checkpoint accepted and same run continued.',
        }),
      },
    };
    expect(() => resumeAutopilot(resumeArgs)).toThrow('AUTOPILOT_CHECKPOINT_ACCEPTANCE_REQUIRED');
    expect(() => resumeAutopilot({
      ...resumeArgs,approvedCheckpointRunId:'old-run',approvedCheckpointPlanId:'PLAN-CHECK',
    })).toThrow('AUTOPILOT_CHECKPOINT_ACCEPTANCE_REQUIRED');
    expect(() => resumeAutopilot({
      ...resumeArgs,approvedCheckpointRunId:run.runId,approvedCheckpointPlanId:'PLAN-OTHER',
    })).toThrow('AUTOPILOT_CHECKPOINT_ACCEPTANCE_REQUIRED');
    expect(readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value.status).toBe('paused');

    const accepted=resumeAutopilot({
      ...resumeArgs,approvedCheckpointRunId:run.runId,approvedCheckpointPlanId:'PLAN-CHECK',
    });
    expect(accepted.value.runId).toBe(run.runId);
    for (let attempt=0;attempt<50;attempt+=1) {
      if (readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value.status === 'completed') break;
      await Bun.sleep(10);
    }
    const completed=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value;
    expect(completed.status).toBe('completed');
    expect(completed.runId).toBe(run.runId);
    expect(completed.evidenceRefs).toEqual(['commit:abc']);
  });

  test('resumes a persisted running run after Runtime restart without creating a second lifecycle owner',async() => {
    const fx=fixture('restart');
    const enrolled=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      policy:{maxTurns:3,maxToolCalls:3,maxTotalTokens:10_000},
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,
      checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',
      requirementRevision:1,
      grantId:enrolled.grant.grantId,
      policy:enrolled.policy,
    });

    resumeAutopilot({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,
      requirementId:'REQ-AUTO',
      dependencies:{
        apiKey:'test',toolDefinitions:[],executeTool:async()=>({}),
        fetchImpl:async()=>response('forge_autopilot_decision',{
          action:'complete',summary:'Recovered persisted run completed safely.',evidence_refs:['commit:restart'],
        }),
      },
    });

    for (let attempt=0;attempt<50;attempt+=1) {
      if (readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')?.value.status === 'completed') break;
      await Bun.sleep(10);
    }
    const run=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value;
    expect(run.status).toBe('completed');
    expect(run.evidenceRefs).toEqual(['commit:restart']);
  });

  test('uses the enrolled Responses endpoint, flattens tools, and normalizes provider usage',async() => {
    const fx=fixture('responses');
    const enrolled=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      policy:{
        endpoint:'https://responses.example.invalid/v1',
        protocol:'responses',
        model:'responses-model',
        maxTurns:2,
        maxToolCalls:2,
        maxTotalTokens:1000,
      },
    });
    expect(enrolled.grant.constraints).toMatchObject({
      endpoint:'https://responses.example.invalid/v1',
      protocol:'responses',
      model:'responses-model',
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,
      checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',
      requirementRevision:1,
      grantId:enrolled.grant.grantId,
      policy:enrolled.policy,
    });
    let observedUrl='';
    let observedBody:Record<string,unknown>={};
    await runAutopilotLoop(
      fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,
      {
        apiKey:'test-key',
        toolDefinitions:executeCommandDefinition,
        executeTool:async()=>({ok:true}),
        validateAuthorization:()=>({ok:true}),
        fetchImpl:async(input,init)=>{
          observedUrl=String(input);
          observedBody=JSON.parse(String(init?.body ?? '{}')) as Record<string,unknown>;
          return responsesResponse('forge_autopilot_decision',{
            action:'complete',
            summary:'Responses provider completed the bounded slice.',
            evidence_refs:['commit:responses'],
          });
        },
      },
    );
    expect(observedUrl).toBe('https://responses.example.invalid/v1/responses');
    expect(observedBody.model).toBe('responses-model');
    expect(typeof observedBody.instructions).toBe('string');
    expect(Array.isArray(observedBody.input)).toBe(true);
    expect((observedBody.input as Array<Record<string,unknown>>)[0]?.role).toBe('user');
    const tools=observedBody.tools as Array<Record<string,unknown>>;
    expect(tools.some((tool)=>tool.name==='execute_command' && !('function' in tool))).toBe(true);
    const run=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value;
    expect(run.status).toBe('completed');
    expect(run.usage).toMatchObject({promptTokens:17,completionTokens:5,totalTokens:22,turns:1,toolCalls:1});
    expect(run.evidenceRefs).toEqual(['commit:responses']);
  });

  test('does not execute a model response after the Requirement changes in flight', async () => {
    const fx = fixture('revision-during-model');
    const enrolled = authorize({
      controllerHome: fx.controllerHome, repoId: fx.repository.repoId, checkoutId: fx.repository.activeCheckoutId,
      requirementId: 'REQ-AUTO', confirmAuthorization: true,
    });
    createAutopilotRun(fx.controllerHome, {
      repoId: fx.repository.repoId, checkoutId: enrolled.checkoutId, requirementId: 'REQ-AUTO',
      requirementRevision: 1, grantId: enrolled.grant.grantId, policy: enrolled.policy,
    });
    let effects = 0;
    await runAutopilotLoop(fx.controllerHome, fx.repository.repoId, 'REQ-AUTO', new AbortController().signal, {
      apiKey: 'fixture-key',
      toolDefinitions: executeCommandDefinition,
      executeTool: async () => { effects++; return { ok: true }; },
      validateAuthorization: () => ({ ok: true }),
      fetchImpl: async () => {
        reviseRequirementSemantic({ controllerHome: fx.controllerHome }, 'REQ-AUTO', {
          expectedRevision: 1, outcomeStatement: 'A different approved goal.',
        });
        return response('execute_command', { command: ['touch', 'stale-effect'] });
      },
    });
    expect(effects).toBe(0);
    const run = readAutopilotRun(fx.controllerHome, fx.repository.repoId, 'REQ-AUTO')!.value;
    expect(run.status).toBe('paused');
    expect(run.stopReason).toContain('requirement_revision_changed');
    expect(run.usage.turns).toBe(1);
  });

  test('revalidates the Requirement between tools returned in one model response', async () => {
    const fx = fixture('revision-between-tools');
    const enrolled = authorize({
      controllerHome: fx.controllerHome, repoId: fx.repository.repoId, checkoutId: fx.repository.activeCheckoutId,
      requirementId: 'REQ-AUTO', confirmAuthorization: true,
    });
    createAutopilotRun(fx.controllerHome, {
      repoId: fx.repository.repoId, checkoutId: enrolled.checkoutId, requirementId: 'REQ-AUTO',
      requirementRevision: 1, grantId: enrolled.grant.grantId, policy: enrolled.policy,
    });
    let toolCalls = 0;
    const multiToolResponse = new Response(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call-read',
              type: 'function',
              function: { name: 'read_repository_file', arguments: JSON.stringify({ path: 'README.md' }) },
            },
            {
              id: 'call-write',
              type: 'function',
              function: { name: 'execute_command', arguments: JSON.stringify({ command: ['touch', 'stale-second-effect'] }) },
            },
          ],
        },
      }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });

    await runAutopilotLoop(fx.controllerHome, fx.repository.repoId, 'REQ-AUTO', new AbortController().signal, {
      apiKey: 'test-api-key',
      toolDefinitions: [
        {
          name: 'read_repository_file',
          description: 'Read one repository file.',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        },
        ...executeCommandDefinition,
      ],
      executeTool: async () => {
        toolCalls += 1;
        reviseRequirementSemantic({ controllerHome: fx.controllerHome }, 'REQ-AUTO', {
          expectedRevision: 1, outcomeStatement: 'A newer approved goal.',
        });
        return { ok: true };
      },
      validateAuthorization: () => ({ ok: true }),
      fetchImpl: async () => multiToolResponse,
    });

    expect(toolCalls).toBe(1);
    const run = readAutopilotRun(fx.controllerHome, fx.repository.repoId, 'REQ-AUTO')!.value;
    expect(run.status).toBe('paused');
    expect(run.stopReason).toContain('requirement_revision_changed');
    expect(run.usage.toolCalls).toBe(1);
  });

  test('does not execute a model response after its grant is revoked in flight', async () => {
    const fx = fixture('revoked-during-model');
    const enrolled = authorize({
      controllerHome: fx.controllerHome, repoId: fx.repository.repoId, checkoutId: fx.repository.activeCheckoutId,
      requirementId: 'REQ-AUTO', confirmAuthorization: true,
    });
    createAutopilotRun(fx.controllerHome, {
      repoId: fx.repository.repoId, checkoutId: enrolled.checkoutId, requirementId: 'REQ-AUTO',
      requirementRevision: 1, grantId: enrolled.grant.grantId, policy: enrolled.policy,
    });
    let valid = true;
    let effects = 0;
    await runAutopilotLoop(fx.controllerHome, fx.repository.repoId, 'REQ-AUTO', new AbortController().signal, {
      apiKey: 'fixture-key',
      toolDefinitions: executeCommandDefinition,
      executeTool: async () => { effects++; return { ok: true }; },
      validateAuthorization: () => ({ ok: valid, reason: 'authorization_expired_or_revoked' }),
      fetchImpl: async () => {
        valid = false;
        return response('execute_command', { command: ['touch', 'revoked-effect'] });
      },
    });
    expect(effects).toBe(0);
    const run = readAutopilotRun(fx.controllerHome, fx.repository.repoId, 'REQ-AUTO')!.value;
    expect(run.status).toBe('paused');
    expect(run.stopReason).toBe('authorization_expired_or_revoked');
  });

  test('rejects a remote-write command before the existing repository executor is invoked',async() => {
    const fx=fixture('risk');
    const enrolled=authorize({
      controllerHome:fx.controllerHome,
      repoId:fx.repository.repoId,checkoutId:fx.repository.activeCheckoutId,
      requirementId:'REQ-AUTO',
      confirmAuthorization:true,
      policy:{maxTurns:3,maxToolCalls:3,maxTotalTokens:10_000},
    });
    createAutopilotRun(fx.controllerHome,{
      repoId:fx.repository.repoId,
      checkoutId:enrolled.checkoutId,
      requirementId:'REQ-AUTO',
      requirementRevision:1,
      grantId:enrolled.grant.grantId,
      policy:defaultAutopilotPolicy({maxTurns:3,maxToolCalls:3,maxTotalTokens:10_000}),
    });
    let fetchCount=0;
    let executorCalls=0;
    await runAutopilotLoop(
      fx.controllerHome,fx.repository.repoId,'REQ-AUTO',new AbortController().signal,
      {
        apiKey:'test',
        toolDefinitions:executeCommandDefinition,
        executeTool:async(name)=>{ if (name !== 'execute_command') return { ok: true }; executorCalls += 1; return {ok:true}; },
        validateAuthorization:()=>({ok:true}),
        fetchImpl:async()=>{
          fetchCount += 1;
          if (fetchCount === 1) return response('execute_command',{command:['git','push','origin','main']});
          return response('forge_autopilot_decision',{action:'blocked',summary:'Remote write is outside the authorization.'});
        },
      },
    );
    expect(executorCalls).toBe(0);
    const run=readAutopilotRun(fx.controllerHome,fx.repository.repoId,'REQ-AUTO')!.value;
    expect(run.status).toBe('blocked');
    expect(run.usage.turns).toBe(2);
    expect(run.usage.toolCalls).toBe(2);
  });
});
