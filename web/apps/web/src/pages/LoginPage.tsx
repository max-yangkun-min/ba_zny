import { useAuthStore } from "@agent/core"
import { useState } from "react"

export function LoginPage() {
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [isRegister, setIsRegister] = useState(false)
  const { login, register, loading, error } = useAuthStore()

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isRegister) {
      await register(username, password)
    } else {
      await login(username, password)
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))]">
      <div className="w-full max-w-sm rounded-lg border p-6">
        <h1 className="mb-6 text-center text-xl font-semibold">
          {isRegister ? "Register" : "Login"}
        </h1>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <input
            type="text"
            placeholder="Username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            className="rounded-md border bg-transparent px-3 py-2 text-sm"
            required
          />
          <input
            type="password"
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="rounded-md border bg-transparent px-3 py-2 text-sm"
            required
          />
          {error && <p className="text-sm text-[hsl(var(--destructive))]">{error}</p>}
          <button
            type="submit"
            disabled={loading}
            className="rounded-md bg-[hsl(var(--primary))] px-3 py-2 text-sm text-[hsl(var(--primary-foreground))] disabled:opacity-50"
          >
            {loading ? "..." : isRegister ? "Register" : "Login"}
          </button>
          <button
            type="button"
            onClick={() => setIsRegister(!isRegister)}
            className="text-sm text-[hsl(var(--muted-foreground))] hover:underline"
          >
            {isRegister ? "Already have an account? Login" : "Need an account? Register"}
          </button>
        </form>
      </div>
    </div>
  )
}
