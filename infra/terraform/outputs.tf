output "kubeconfig_path" {
  value = pathexpand("~/.kube/config")
}

output "kubernetes_context" {
  value = "minikube"
}

output "argocd_namespace" {
  value = helm_release.argocd.namespace
}