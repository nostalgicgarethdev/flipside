import { useEffect, useRef } from "react";
// Flowing contour field: thin isolines of a slow noise field, drawn in a fragment shader. Lines bend toward the pointer.
const FRAG = `precision mediump float;
uniform vec2 r; uniform float t; uniform vec2 m;
float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
float fbm(vec2 p){float v=0.,a=.5;for(int i=0;i<4;i++){v+=a*n(p);p*=2.03;a*=.5;}return v;}
void main(){
  vec2 uv=gl_FragCoord.xy/r.y; vec2 mp=m/r.y;
  float d=distance(uv,mp);
  vec2 q=uv*vec2(1.6,2.4)+vec2(t*.035,-t*.02);
  float f=fbm(q+fbm(q*.8+t*.02))+.18*exp(-d*d*9.);
  float k=f*14.; float g=abs(fract(k)-.5);
  float line=smoothstep(.43,.5,g);
  float fade=smoothstep(0.,.55,gl_FragCoord.x/r.x)*(.55+.45*smoothstep(0.,1.,gl_FragCoord.y/r.y));
  vec3 base=vec3(.30,.25,.46); vec3 iris=vec3(.64,.55,1.);
  vec3 col=mix(base,iris,exp(-d*d*6.)*.9);
  gl_FragColor=vec4(col*line*fade,line*fade*.85);
}`;
export function Contours({ className = "fx" }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current!; const gl = c.getContext("webgl", { premultipliedAlpha: false, antialias: true }) as WebGLRenderingContext | null;
    if (!gl) return; gl.getExtension("OES_standard_derivatives");
    const sh = (type: number, src: string) => { const s = gl.createShader(type)!; gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, "attribute vec2 a;void main(){gl_Position=vec4(a,0,1);}"));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) return; gl.useProgram(p);
    const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(p, "a"); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const ur = gl.getUniformLocation(p, "r"), ut = gl.getUniformLocation(p, "t"), um = gl.getUniformLocation(p, "m");
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    let mx = -9999, my = -9999, tx = -9999, ty = -9999, raf = 0, t0 = performance.now();
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const onMove = (e: PointerEvent) => { const rc = c.getBoundingClientRect(); const dpr = c.width / rc.width; tx = (e.clientX - rc.left) * dpr; ty = (rc.bottom - e.clientY) * dpr; if (mx < -999) { mx = tx; my = ty; } };
    window.addEventListener("pointermove", onMove);
    const size = () => { const dpr = Math.min(devicePixelRatio, 1.75); c.width = c.clientWidth * dpr; c.height = c.clientHeight * dpr; gl.viewport(0, 0, c.width, c.height); };
    const ro = new ResizeObserver(size); ro.observe(c); size();
    const frame = (now: number) => {
      mx += (tx - mx) * .06; my += (ty - my) * .06;
      gl.uniform2f(ur, c.width, c.height); gl.uniform1f(ut, still ? 4 : (now - t0) / 1000); gl.uniform2f(um, mx, my);
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      if (!still && !document.hidden) raf = requestAnimationFrame(frame); else if (!still) raf = window.setTimeout(() => requestAnimationFrame(frame), 500) as any;
    };
    raf = requestAnimationFrame(frame);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); window.removeEventListener("pointermove", onMove); };
  }, []);
  return <canvas ref={ref} className={className} aria-hidden="true" />;
}
