// Samsung DEV-only direct Live-TV via local VDR streamdev-server MPEG-TS.
// Explicit user-configured host, one selected Public-v1 VDR channel ID, native AVPlay.
// No API-v1 MediaSession, no cookies, no URL tokens and no background autoplay.
// Only used after a conscious user action. Does not change the protected API-v1 player.
export function parseStreamdevBase(input) {
  if (typeof input!=="string" || input.length>180) return null;
  var value=input.trim().replace(/\/$/,"");
  var match=/^http:\/\/([^\/:?#@]+):(\d{1,5})$/.exec(value);
  if (!match) return null;
  var host=match[1].toLowerCase(),port=Number(match[2]);
  if (port<1 || port>65535) return null;
  // Direct-stream trial is limited to an explicitly configured local endpoint.
  // Do not accidentally turn the TV into a client for arbitrary external URLs.
  var ipv4=/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  var local=false;
  if (ipv4) {
    var n=ipv4.slice(1).map(Number);
    local=n.every(function(x){return x>=0&&x<=255;}) &&
      (n[0]===10 || (n[0]===172 && n[1]>=16 && n[1]<=31) ||
       (n[0]===192 && n[1]===168));
  } else local=/^[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})*\.local$/.test(host);
  return local ? "http://"+host+":"+port : null;
}
export function streamdevChannelUrl(base,channelId) {
  var url=parseStreamdevBase(base);
  if (!url || typeof channelId!=="string" ||
      !/^[A-Za-z0-9._-]{1,128}$/.test(channelId))
    return null;
  return url+"/TS/"+encodeURIComponent(channelId);
}
export function createStreamdevLivePlayer(environment) {
  var api=environment&&environment.webapis&&environment.webapis.avplay;
  var generation=0,active=false,busy=false,opened=false;
  var startedAt=null,prepareMs=null,playMs=null,firstClockMs=null;
  var bufferAt=null,bufferMs=null,clockSample=null;
  function now() {
    var perf=environment&&environment.performance;
    try {
      if(perf&&typeof perf.now==="function"){
        var value=perf.now();
        if(typeof value==="number"&&isFinite(value))return value;
      }
    }catch(_){}
    return Date.now();
  }
  function elapsed(since) {
    if(since===null)return null;
    var duration=now()-since;
    return isFinite(duration)&&duration>=0&&duration<=3600000?Math.round(duration):null;
  }
  function timing() {
    return {prepareMs:prepareMs,playMs:playMs,firstClockMs:firstClockMs,bufferMs:bufferMs};
  }
  function errorDetail(stage,error) {
    var allowed=["NotSupportedError","InvalidValuesError","InvalidAccessError",
      "InvalidStateError","UnknownError","TypeMismatchError",
      "PLAYER_ERROR_NONE","PLAYER_ERROR_INVALID_PARAMETER","PLAYER_ERROR_NO_SUCH_FILE",
      "PLAYER_ERROR_INVALID_OPERATION","PLAYER_ERROR_SEEK_FAILED",
      "PLAYER_ERROR_INVALID_STATE","PLAYER_ERROR_NOT_SUPPORTED_FILE",
      "PLAYER_ERROR_INVALID_URI","PLAYER_ERROR_CONNECTION_FAILED",
      "PLAYER_ERROR_GENEREIC","PLAYER_ERROR_GENERIC"];
    var raw=error&&typeof error==="object"?error.name:error;
    var code=error&&typeof error==="object"?error.code:raw;
    var detail={stage:stage,timing:timing()};
    if(typeof raw==="string"&&allowed.indexOf(raw)>=0)detail.code=raw;
    else if(typeof code==="number"&&isFinite(code)&&Math.floor(code)===code&&code>=0&&code<=999999)
      detail.code=String(code);
    return detail;
  }
  function available() {
    return !!(api&&typeof api.open==="function"&&
      typeof api.prepareAsync==="function"&&typeof api.play==="function"&&
      typeof api.stop==="function"&&typeof api.close==="function");
  }
  function stop() {
    generation++;active=false;busy=false;
    var result={stop:"not-open",close:"not-open",timing:timing()};
    // NEVER close a player that was never opened by this adapter.
    // The Recording adapter shares the singleton native AVPlay instance.
    if (!opened) return result;
    opened=false;
    try{api.stop();result.stop="ok";}catch(_){result.stop="failed";}
    try{api.close();result.close="ok";}catch(_){result.close="failed";}
    return result;
  }
  function start(base,channelId,onState) {
    var url=streamdevChannelUrl(base,channelId);
    if(!available()||!url||typeof onState!=="function"){
      if(typeof onState==="function")onState("unsupported",{stage:"input"});
      return false;
    }
    if(busy||active)return false;
    busy=true;
    var token=++generation;
    startedAt=now();prepareMs=null;playMs=null;firstClockMs=null;
    bufferAt=null;bufferMs=null;clockSample=null;
    try {
      api.open(url);
      opened=true;
      if(typeof api.setDisplayRect==="function")
        api.setDisplayRect(0,0,1920,1080);
      if(typeof api.setDisplayMethod==="function")
        try{api.setDisplayMethod("PLAYER_DISPLAY_MODE_LETTER_BOX");}catch(_){}
      if(typeof api.setListener==="function")
        api.setListener({
          onbufferingstart:function(){
            if(token!==generation)return;
            if(bufferAt===null)bufferAt=now();
            onState("buffering",timing());
          },
          onbufferingcomplete:function(){
            if(token!==generation)return;
            bufferMs=elapsed(bufferAt);bufferAt=null;
            onState("ready",timing());
          },
          oncurrentplaytime:function(ms){
            if(token!==generation||!active||typeof ms!=="number"||
               !isFinite(ms)||ms<0||ms>4294967295||Math.floor(ms)!==ms)return;
            var previous=clockSample;clockSample=ms;
            // Clock progress is transport-local evidence, not decoded
            // picture/audio or server first-byte timing. Emit once per run.
            if(firstClockMs===null&&previous!==null&&ms>previous){
              firstClockMs=elapsed(startedAt);
              if(firstClockMs!==null)onState("progress",timing());
            }
          },
          onstreamcompleted:function(){
            if(token!==generation)return;
            // A continuous TS stream ending means provider/connection EOF.
            var cleanup=stop();onState("ended",{timing:cleanup.timing,cleanup:cleanup.close});
          },
          onerror:function(error){
            if(token!==generation)return;
            var detail=errorDetail("stream",error);
            detail.cleanup=stop().close;onState("error",detail);
          }
        });
      // Publish before prepareAsync: a synchronous success/error callback
      // must not be overwritten by a stale "preparing" message.
      if(token!==generation)return false;
      onState("preparing",timing());
      if(token!==generation)return false;
      api.prepareAsync(function(){
        if(token!==generation||!busy)return;
        prepareMs=elapsed(startedAt);
        try {
          api.play();
          if(token!==generation)return;
          playMs=elapsed(startedAt);busy=false;active=true;
          onState("playing",timing());
        } catch(error) {
          if(token!==generation)return;
          var detail=errorDetail("play",error);
          detail.cleanup=stop().close;onState("error",detail);
        }
      },function(error){
        if(token!==generation||!busy)return;
        var detail=errorDetail("prepare",error);
        detail.cleanup=stop().close;onState("error",detail);
      });
      return token===generation;
    } catch(error) {
      if(token!==generation)return false;
      var detail=errorDetail("open",error);
      detail.cleanup=stop().close;onState("error",detail);
      return false;
    }
  }
  function pauseOrResume(action) {
    if(!active)return "unavailable";
    // Pausing an unbounded real-time broadcast can create an unbounded gap
    // in the decoder. First reliability slice supports STOP, not time shift.
    return "live_no_pause";
  }
  return {available:available,start:start,stop:stop,pauseOrResume:pauseOrResume,
    inspectTiming:timing,isBusy:function(){return busy;},isActive:function(){return active;}};
}
