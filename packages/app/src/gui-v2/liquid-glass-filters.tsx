import panelRim from "./assets/liquid-glass-panel.png"
import composerRim from "./assets/liquid-glass-composer.png"
import railRim from "./assets/liquid-glass-rail.png"

// The maps are neutral in the middle. Only a thin rim displaces the backdrop;
// the rail map has a horizontal displacement on its inner edge only.
function RimFilter(props: { id: string; map: string; scale: number }) {
  return (
    <filter id={props.id} x="0" y="0" width="100%" height="100%" primitiveUnits="objectBoundingBox" color-interpolation-filters="sRGB">
      <feImage href={props.map} x="0" y="0" width="1" height="1" preserveAspectRatio="none" result="rim" />
      <feDisplacementMap in="SourceGraphic" in2="rim" scale={props.scale} xChannelSelector="R" yChannelSelector="G" />
    </filter>
  )
}

export function LiquidGlassFilters() {
  return (
    <svg class="v2-liquid-defs" width="0" height="0" aria-hidden="true">
      <defs>
        <RimFilter id="v2-liquid-panel" map={panelRim} scale={0.085} />
        <RimFilter id="v2-liquid-capsule" map={panelRim} scale={0.046} />
        <RimFilter id="v2-liquid-composer" map={composerRim} scale={0.056} />
        <RimFilter id="v2-liquid-rail" map={railRim} scale={0.078} />
      </defs>
    </svg>
  )
}
