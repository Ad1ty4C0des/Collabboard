import type { DataResponse, LoginInput, RegisterInput, UserDTO } from '@collabboard/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { api } from '@/lib/api';
import { qk } from '@/lib/queryKeys';

type AuthResult = DataResponse<{ user: UserDTO }>;

function useSessionMutation<TInput>(path: string, buildBody?: (input: TInput) => unknown) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: TInput) =>
      api<AuthResult>(path, {
        method: 'POST',
        body: buildBody ? buildBody(input) : input,
      }),
    onSuccess: (res) => {
      queryClient.setQueryData(qk.me, res.data.user);
    },
  });
}

export const useLogin = () => useSessionMutation<LoginInput>('/auth/login');
export const useRegister = () => useSessionMutation<RegisterInput>('/auth/register');
export const useGuestLogin = () => useSessionMutation<void>('/auth/guest', () => ({}));

export function useLogout() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  return useMutation({
    mutationFn: () => api<void>('/auth/logout', { method: 'POST' }),
    onSuccess: () => {
      queryClient.clear();
      navigate('/login', { replace: true });
    },
  });
}
