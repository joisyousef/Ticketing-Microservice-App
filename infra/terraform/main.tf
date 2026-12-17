
locals {
  kubeconfig_path    = pathexpand("~/.kube/config")
  kubeconfig_context = "minikube"
}

provider "kubernetes" {
  config_path    = local.kubeconfig_path
  config_context = local.kubeconfig_context
}

provider "helm" {
  kubernetes = {
    config_path    = local.kubeconfig_path
    config_context = local.kubeconfig_context
  }
}

resource "helm_release" "argocd" {
  name       = "argocd"
  namespace  = "argocd"
  repository = "https://argoproj.github.io/argo-helm"
  chart      = "argo-cd"
  version    = "10.20.4"

  create_namespace = true
  wait             = true
  timeout          = 600
}


resource "helm_release" "sealed_secrets" {
  name       = "sealed-secrets"
  namespace  = "kube-system"
  repository = "https://bitnami.github.io/sealed-secrets"
  chart      = "sealed-secrets"
  version    = "2.22.0"

  wait    = true
  timeout = 300

  values = [
    yamlencode({
      fullnameOverride = "sealed-secrets-controller"
    })
  ]
}
