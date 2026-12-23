import { poses, type Pose } from "./duo"
import "./baby-sprite.css"

export function DuoSprite(props: { pose: Pose }) {
  const index = () => poses.indexOf(props.pose)
  return (
    <span
      class="bean-duo"
      aria-hidden="true"
      data-pose={props.pose}
      style={{ "background-position": (index() % 3) * 50 + "% " + Math.floor(index() / 3) * 50 + "%" }}
    />
  )
}

export function beanImage(warmth: number, born: number) {
  return born ? "/pet/bean.png" : "/pet/bean-egg-" + (warmth >= 8000 ? 2 : warmth >= 4000 ? 1 : 0) + ".svg"
}
