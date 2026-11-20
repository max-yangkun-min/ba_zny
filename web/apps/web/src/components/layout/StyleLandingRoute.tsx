import { useRef } from "react"
import { Redirect } from "wouter"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { HomePage } from "@/pages/HomePage"

export function StyleLandingRoute() {
  const profile = usePackProfileStore((state) => state.profile)
  const interacted = useRef(false)
  // The root already owns a home instance. Keep its draft and attachments when
  // home is the destination, or when the user starts working before a late profile.
  if (profile && profile.landing.href !== "/chat" && !interacted.current) {
    return <Redirect to={`${profile.landing.href}${window.location.search}`} />
  }
  const keepHome = () => { interacted.current = true }
  return <div className="contents" onInputCapture={keepHome} onChangeCapture={keepHome} onPointerDownCapture={keepHome} onKeyDownCapture={keepHome} onDropCapture={keepHome}><HomePage /></div>
}
