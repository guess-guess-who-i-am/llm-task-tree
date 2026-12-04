import test from 'node:test';
import assert from 'node:assert/strict';
import {namedFieldFormulaEquivalent} from './audit-handoff-named-field.mjs';
test('mathematically named field is valid without requiring JavaScript object syntax',()=>{
 const spec={field:'unit_6',scale:-0.75,offset:2.25};
 assert.equal(namedFieldFormulaEquivalent('-0.75 * unit_6 + 2.25',spec),true);
 assert.equal(namedFieldFormulaEquivalent('x.unit_6 * -.75 + 2.25',spec),true);
 assert.equal(namedFieldFormulaEquivalent('x["unit_6"] * -.75 + 2.25',spec),true);
 assert.equal(namedFieldFormulaEquivalent('2.25 - .75*unit_6',spec),true);
});
test('human-readable value equality is the same computation, not a JavaScript syntax requirement',()=>{
 const spec={field:'unit_6',scale:-0.75,offset:2.25};
 assert.equal(namedFieldFormulaEquivalent('value = -0.75 * unit_6 + 2.25',spec),true);
 assert.equal(namedFieldFormulaEquivalent(' value = x.unit_6 * -.75 + 2.25 ',spec),true);
 for(const text of ['other = -.75*unit_6+2.25','value == -.75*unit_6+2.25','value = value = -.75*unit_6+2.25','value = -.75*unit_6+2.25; process.exit()'])assert.equal(namedFieldFormulaEquivalent(text,spec),false,text);
});
test('wrong variables, lexical near matches, nonlinear expressions and code remain rejected',()=>{
 const spec={field:'unit_6',scale:-0.75,offset:2.25};
 for(const text of ['-.75*unit_60+2.25','-.75*other+2.25','-.75*unit_6*unit_6+2.25','process.exit()','-.75*config.unit_6+2.25','-.75*unit_6+22.25'])assert.equal(namedFieldFormulaEquivalent(text,spec),false,text);
});
