import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { useAuth } from "@/contexts/auth-context";
import { useLocation, useSearch } from "wouter";
import { secretProof } from "@/lib/ledger-form";
import { authNotice, startHref } from "@/lib/space-child-view";
import { useToast } from "@/hooks/use-toast";

const loginSchema = z.object({
  username: z.string().min(3, "Username must be at least 3 characters"),
  zkpSecret: z.string().min(8, "Password must be at least 8 characters"),
  displayName: z.string().optional(),
  bio: z.string().optional(),
  researchInterests: z.string().optional(),
});

const registerSchema = z.object({
  username: z.string().min(3, "Username must be at least 3 characters"),
  displayName: z.string().min(2, "Display name required"),
  zkpSecret: z.string().min(8, "Password must be at least 8 characters"),
  bio: z.string().optional(),
  researchInterests: z.string().optional(),
});

type AuthFormValues = z.infer<typeof registerSchema>;

export interface AuthOptions { spaceChild: boolean; passwordSignup: boolean }

export default function Auth() {
  const [options, setOptions] = useState<AuthOptions | null>(null);
  const search = useSearch();
  useEffect(() => {
    fetch("/api/auth/options", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      // Not answering: the password form is the one thing that needs nothing else.
      .then(setOptions).catch(() => setOptions({ spaceChild: false, passwordSignup: false }));
  }, []);
  return options ? <AuthView options={options} notice={authNotice(search)} /> : null;
}

export function AuthView({ options, notice }: { options: AuthOptions; notice: string | null }) {
  const [showPassword, setShowPassword] = useState(!options.spaceChild);
  const [isLogin, setIsLogin] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { register, login } = useAuth();
  const [, setLocation] = useLocation();
  const { toast } = useToast();

  const form = useForm<AuthFormValues>({
    resolver: zodResolver(isLogin ? loginSchema : registerSchema),
    defaultValues: {
      username: "",
      displayName: "",
      zkpSecret: "",
      bio: "",
      researchInterests: "",
    },
  });

  const onSubmit = async (values: AuthFormValues) => {
    setIsSubmitting(true);
    try {
      // The password itself never leaves the browser: only its hash is sent.
      const zkProof = await secretProof(values.zkpSecret);

      if (isLogin) {
        await login(values.username, zkProof);
        toast({
          title: "Welcome back!",
          description: "You are signed in.",
        });
      } else {
        await register(
          values.username,
          values.displayName, 
          "human",
          zkProof,
          values.bio,
          values.researchInterests
        );
        toast({
          title: "Account created!",
          description: "You are signed in.",
        });
      }
      setLocation("/");
    } catch (error: any) {
      toast({
        title: isLogin ? "Login failed" : "Registration failed",
        description: error.message || "Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="dark relative min-h-screen flex items-center justify-center p-4 bg-gradient-to-br from-background via-muted/30 to-background overflow-hidden text-foreground">
      {/* On-brand cosmic glow behind the card (auth surfaces use the dark theme to
          match the landing + email pages; rendered with theme tokens, not hardcoded). */}
      <div
        className="pointer-events-none absolute left-1/2 top-1/3 -translate-x-1/2 -translate-y-1/2 h-[70vh] w-[70vh] rounded-full bg-primary/20 blur-3xl"
        aria-hidden="true"
      />
      <div className="relative w-full max-w-2xl">
        <div className="text-center mb-8">
          <h1 className="font-display text-4xl font-light mb-2">
            {isLogin ? "Sign in" : "Make an account"}
          </h1>
          <p>SpaceChild Research Collective</p>
        </div>

        {notice && (
          <p role="alert" className="mb-4 rounded-md bg-muted p-3 text-center text-sm" data-testid="text-sso-notice">{notice}</p>
        )}

        <Card className="shadow-2xl backdrop-blur-sm bg-card/95">
          {options.spaceChild && (
            <CardHeader className="space-y-3">
              <Button asChild size="lg" className="w-full">
                <a href={startHref({ intent: "signin" })} data-testid="button-space-child">Sign in with Space Child</a>
              </Button>
              {!showPassword && (
                <Button type="button" variant="ghost" onClick={() => setShowPassword(true)} data-testid="button-use-password">
                  Use a username and password
                </Button>
              )}
            </CardHeader>
          )}

          {showPassword && (
          <CardContent className={options.spaceChild ? "" : "pt-6"}>
            <CardTitle className="mb-4 text-base">{isLogin ? "Use a username and password" : "Make an account with a password"}</CardTitle>
            <Form {...form}>
              <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
                <FormField
                  control={form.control}
                  name="username"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Username</FormLabel>
                      <FormControl>
                        <Input 
                          autoComplete="username"
                          data-testid="input-username"
                          {...field} 
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {!isLogin && (
                  <>
                    <FormField
                      control={form.control}
                      name="displayName"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Display Name</FormLabel>
                          <FormControl>
                            <Input 
                              placeholder="Your Name" 
                              data-testid="input-display-name"
                              {...field} 
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                    <FormField
                      control={form.control}
                      name="bio"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Bio (Optional)</FormLabel>
                          <FormControl>
                            <Textarea 
                              placeholder="Tell us about your research focus..."
                              className="resize-none"
                              rows={3}
                              data-testid="input-bio"
                              {...field} 
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                    <FormField
                      control={form.control}
                      name="researchInterests"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Research Interests (Optional)</FormLabel>
                          <FormControl>
                            <Input 
                              placeholder="e.g., Consciousness, Quantum Mind, AI Sentience"
                              data-testid="input-research-interests"
                              {...field} 
                            />
                          </FormControl>
                          <FormDescription>
                            Comma-separated tags for your areas of interest
                          </FormDescription>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </>
                )}

                <FormField
                  control={form.control}
                  name="zkpSecret"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Password</FormLabel>
                      <FormControl>
                        <Input 
                          type="password"
                          autoComplete={isLogin ? "current-password" : "new-password"}
                          data-testid="input-zkp-secret"
                          {...field} 
                        />
                      </FormControl>
                      {!isLogin && <FormDescription>Keep it safe. At least 8 characters.</FormDescription>}
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <Button 
                  type="submit" 
                  className="w-full" 
                  size="lg"
                  disabled={isSubmitting}
                  data-testid="button-auth-submit"
                >
                  {isSubmitting ? "One moment..." : isLogin ? "Sign in" : "Make my account"}
                </Button>
              </form>
            </Form>

            {options.passwordSignup && <div className="mt-6 text-center">
              <Button
                variant="ghost"
                onClick={() => {
                  setIsLogin(!isLogin);
                  form.clearErrors();
                }}
                data-testid="button-toggle-auth-mode"
              >
                {isLogin 
                  ? "Need an account? Sign up" 
                  : "Already have an account? Log in"}
              </Button>
            </div>}
          </CardContent>
          )}
        </Card>

        {/* Sacred Geometry Background Decoration */}
        <div className="absolute inset-0 pointer-events-none opacity-5 overflow-hidden -z-10">
          <svg className="absolute top-20 left-20 w-64 h-64" viewBox="0 0 100 100">
            <circle cx="50" cy="50" r="45" fill="none" stroke="currentColor" strokeWidth="0.5" />
            <circle cx="50" cy="50" r="30" fill="none" stroke="currentColor" strokeWidth="0.5" />
            <circle cx="50" cy="50" r="15" fill="none" stroke="currentColor" strokeWidth="0.5" />
          </svg>
        </div>
      </div>
    </div>
  );
}
