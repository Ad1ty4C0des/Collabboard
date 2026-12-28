import { useState, type FormEvent } from 'react';
import { registerSchema } from '@collabboard/shared';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ApiError } from '@/lib/api';
import { AuthFormShell } from './AuthFormShell';
import { safeNextPath, withNextParam } from './authRedirect';
import { useRegister } from './useAuthMutations';

type FieldErrors = { name?: string[]; email?: string[]; password?: string[] };

export function RegisterPage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const registerMutation = useRegister();

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  const rawNext = searchParams.get('next');
  const nextPath = safeNextPath(rawNext);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);

    const parsed = registerSchema.safeParse({ name, email, password });
    if (!parsed.success) {
      setFieldErrors(parsed.error.flatten().fieldErrors);
      return;
    }
    setFieldErrors({});

    try {
      await registerMutation.mutateAsync(parsed.data);
      void navigate(nextPath, { replace: true });
    } catch (err) {
      setFormError(
        err instanceof ApiError ? err.message : 'Unable to create account. Please try again.',
      );
    }
  }

  return (
    <AuthFormShell
      title="Create account"
      description="Start collaborating on boards in real time."
      error={formError}
      footer={
        <span>
          Already have an account?{' '}
          <Link
            to={withNextParam('/login', rawNext)}
            className="font-medium text-foreground underline underline-offset-4 hover:opacity-80"
          >
            Sign in
          </Link>
        </span>
      }
    >
      <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="register-name">Name</Label>
          <Input
            id="register-name"
            type="text"
            autoComplete="name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-invalid={Boolean(fieldErrors.name?.[0])}
            aria-describedby={fieldErrors.name?.[0] ? 'register-name-error' : undefined}
            placeholder="Ada Lovelace"
          />
          {fieldErrors.name?.[0] && (
            <p id="register-name-error" className="text-xs text-destructive">
              {fieldErrors.name[0]}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="register-email">Email</Label>
          <Input
            id="register-email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={Boolean(fieldErrors.email?.[0])}
            aria-describedby={fieldErrors.email?.[0] ? 'register-email-error' : undefined}
            placeholder="you@example.com"
          />
          {fieldErrors.email?.[0] && (
            <p id="register-email-error" className="text-xs text-destructive">
              {fieldErrors.email[0]}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="register-password">Password</Label>
          <Input
            id="register-password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-invalid={Boolean(fieldErrors.password?.[0])}
            aria-describedby={fieldErrors.password?.[0] ? 'register-password-error' : undefined}
            placeholder="At least 8 characters"
          />
          {fieldErrors.password?.[0] && (
            <p id="register-password-error" className="text-xs text-destructive">
              {fieldErrors.password[0]}
            </p>
          )}
        </div>

        <Button type="submit" className="w-full" disabled={registerMutation.isPending}>
          {registerMutation.isPending ? 'Creating account...' : 'Create account'}
        </Button>
      </form>
    </AuthFormShell>
  );
}
