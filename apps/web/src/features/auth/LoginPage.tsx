import { useState, type FormEvent } from 'react';
import { loginSchema } from '@collabboard/shared';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ApiError } from '@/lib/api';
import { AuthFormShell } from './AuthFormShell';
import { safeNextPath, withNextParam } from './authRedirect';
import { useGuestLogin, useLogin } from './useAuthMutations';

type FieldErrors = { email?: string[]; password?: string[] };

export function LoginPage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const loginMutation = useLogin();
  const guestMutation = useGuestLogin();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  const rawNext = searchParams.get('next');
  const nextPath = safeNextPath(rawNext);
  const busy = loginMutation.isPending || guestMutation.isPending;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);

    const parsed = loginSchema.safeParse({ email, password });
    if (!parsed.success) {
      setFieldErrors(parsed.error.flatten().fieldErrors);
      return;
    }
    setFieldErrors({});

    try {
      await loginMutation.mutateAsync(parsed.data);
      void navigate(nextPath, { replace: true });
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : 'Unable to sign in. Please try again.');
    }
  }

  async function handleGuestLogin() {
    setFormError(null);
    setFieldErrors({});
    try {
      await guestMutation.mutateAsync();
      void navigate(nextPath, { replace: true });
    } catch (err) {
      setFormError(
        err instanceof ApiError ? err.message : 'Demo login is unavailable right now.',
      );
    }
  }

  return (
    <AuthFormShell
      title="Sign in"
      description="Enter your credentials to access your workspaces."
      error={formError}
      footer={
        <span>
          New to CollabBoard?{' '}
          <Link
            to={withNextParam('/register', rawNext)}
            className="font-medium text-foreground underline underline-offset-4 hover:opacity-80"
          >
            Create an account
          </Link>
        </span>
      }
    >
      <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="login-email">Email</Label>
          <Input
            id="login-email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={Boolean(fieldErrors.email?.[0])}
            aria-describedby={fieldErrors.email?.[0] ? 'login-email-error' : undefined}
            placeholder="you@example.com"
          />
          {fieldErrors.email?.[0] && (
            <p id="login-email-error" className="text-xs text-destructive">
              {fieldErrors.email[0]}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="login-password">Password</Label>
          <Input
            id="login-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-invalid={Boolean(fieldErrors.password?.[0])}
            aria-describedby={fieldErrors.password?.[0] ? 'login-password-error' : undefined}
          />
          {fieldErrors.password?.[0] && (
            <p id="login-password-error" className="text-xs text-destructive">
              {fieldErrors.password[0]}
            </p>
          )}
        </div>

        <Button type="submit" className="w-full" disabled={busy}>
          {loginMutation.isPending ? 'Signing in...' : 'Sign in'}
        </Button>
      </form>

      <div className="relative flex items-center py-1">
        <div className="flex-1 border-t border-border" />
        <span className="px-2 text-xs text-muted-foreground">or</span>
        <div className="flex-1 border-t border-border" />
      </div>

      <Button
        type="button"
        variant="outline"
        className="w-full"
        disabled={busy}
        onClick={() => void handleGuestLogin()}
      >
        {guestMutation.isPending ? 'Opening demo...' : 'Try the demo'}
      </Button>
    </AuthFormShell>
  );
}
