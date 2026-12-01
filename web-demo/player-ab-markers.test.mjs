import test from "node:test";
import assert from "node:assert/strict";
import {toggleSourceMarker,nearestMarkerLoop,shiftLoopToFrame,reconcileLoopEndpoint,moveSourceMarker,adjacentSourceMarker} from "./player-ab-markers.mjs";

test("Mark removes a marker at the current source sample and never duplicates it",()=>{
  assert.deepEqual(toggleSourceMarker([120,480],120),[480]);
  assert.deepEqual(toggleSourceMarker([120],121),[120,121],
    "adjacent source samples remain available for a one-sample interval");
  assert.deepEqual(toggleSourceMarker([120,120],120),[]);
  assert.deepEqual(toggleSourceMarker([],120),[120]);
});

test("Loop selects the adjacent marked interval around the current source frame",()=>{
  assert.deepEqual(nearestMarkerLoop([900,100,600,300,600],450,1000),
    {a:300,b:600});
  assert.deepEqual(nearestMarkerLoop([100,600],40,1000),{a:100,b:600});
  assert.deepEqual(nearestMarkerLoop([100,600],900,1000),{a:100,b:600});
  assert.equal(nearestMarkerLoop([100],500,1000),null);
});

test("double-tap loop shift preserves its length and clamps at source edges",()=>{
  assert.deepEqual(shiftLoopToFrame({a:300,b:600},"a",800,1000),
    {a:700,b:1000});
  assert.deepEqual(shiftLoopToFrame({a:300,b:600},"b",100,1000),
    {a:0,b:300});
});

test("all endpoint inputs share the same crossing and source-edge semantics",()=>{
  const loop={a:300,b:600};
  assert.deepEqual(reconcileLoopEndpoint(loop,"a",700,1000),{a:700,b:1000});
  assert.deepEqual(reconcileLoopEndpoint(loop,"b",100,1000),{a:0,b:100});
  assert.deepEqual(reconcileLoopEndpoint(loop,"a",999,1000),{a:999,b:1000});
  assert.deepEqual(reconcileLoopEndpoint(loop,"b",1,1000),{a:0,b:1});
  assert.deepEqual(reconcileLoopEndpoint({a:4,b:5},"a",5,10),{a:5,b:6});
  assert.equal(reconcileLoopEndpoint(loop,"a",1.1,1000),null);
});

test("selected marker movement is exact and rejects collision, absent source and endpoint",()=>{
  const original=[100,200,300];
  assert.deepEqual(moveSourceMarker(original,200,201,400),[100,201,300]);
  assert.deepEqual(moveSourceMarker(original,100,350,400),[200,300,350]);
  assert.deepEqual(original,[100,200,300]);
  assert.equal(moveSourceMarker(original,200,300,400),null);
  assert.equal(moveSourceMarker(original,123,201,400),null);
  assert.equal(moveSourceMarker(original,200,400,400),null);
});
test("marker navigation uses strict source neighbors without wrapping",()=>{
  const marks=[100,101,300];
  assert.equal(adjacentSourceMarker(marks,100,1),101);
  assert.equal(adjacentSourceMarker(marks,101,-1),100);
  assert.equal(adjacentSourceMarker(marks,0,-1),null);
  assert.equal(adjacentSourceMarker(marks,300,1),null);
  assert.equal(adjacentSourceMarker([],100,1),null);
});
