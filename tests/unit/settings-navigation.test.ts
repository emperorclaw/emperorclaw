import test from 'node:test';
import assert from 'node:assert/strict';
import {SETTINGS_SECTIONS,movedSettingsTab,settingsSections,resolveSettingsTab} from '../../src/lib/settings-navigation';
test('settings deep links recover from unknown or unauthorized destinations',()=>{
 const member={isAdmin:false,instanceAdmin:false};
 assert.equal(resolveSettingsTab('profile',member),'profile');
 assert.equal(resolveSettingsTab('unexpected',member),'profile');
 assert.equal(resolveSettingsTab('members',member),'profile');
 assert.equal(resolveSettingsTab('instance',{isAdmin:true,instanceAdmin:false}),'profile');
 assert.equal(resolveSettingsTab('instance',{isAdmin:true,instanceAdmin:true}),'instance');
 const ids=settingsSections(member).flatMap(s=>s.items.map(i=>i.id));
 assert.ok(!ids.includes('displays') && !ids.includes('members') && !ids.includes('instance'));
 assert.deepEqual(ids,['profile','notifications','routines','updates'],'a member sees no page they cannot use');
 assert.equal(new Set(ids).size,ids.length);
});

test('old settings links keep working after the regrouping',()=>{
 const owner={isAdmin:true,instanceAdmin:true};
 for(const id of ['profile','notifications','routines','direct-chats','modules','approvals','tokens','pricing','displays','updates','instance']){
  assert.equal(resolveSettingsTab(id,owner),id);
  assert.equal(movedSettingsTab(id),null);
 }
 assert.equal(movedSettingsTab('members'),'/people');
 assert.equal(movedSettingsTab('runtime-hosts'),'/agents/computers');
 assert.equal(movedSettingsTab('advanced'),'/agents?connect=1');
 assert.equal(movedSettingsTab('connections'),'/agents?connect=1');
 assert.equal(movedSettingsTab(undefined),null);
 assert.equal(movedSettingsTab('constructor'),null);
 assert.ok(!SETTINGS_SECTIONS.some(s=>s.items.some(i=>movedSettingsTab(i.id))));
});
